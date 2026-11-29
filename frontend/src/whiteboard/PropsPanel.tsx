// The whiteboard window's properties panel (whiteboard#29): down the right
// side, it shows and edits whatever is selected, and slides away when
// nothing is. It sits over the canvas, so the canvas never moves or shrinks.
//
// A block's props are a form made from its catalog type's JSON Schema
// (catalog.ts), keyword by keyword (enum, items, properties, min and max),
// never from the types the window knows, so a type added to the catalog
// later gets a form too. Under the props: position, size, rotation, frame,
// lock, and who made it and changed it last. A frame shows its name and
// colour, a line its label, arrow ends, dash and colour, ink its colour and
// width. With several selected it shows what they share, and a change goes
// to each of them.
//
// Every change is one LiveBoard.update: one op to Go's board store, the
// same store agents' board.update changes, so it's one undo. Text and
// numbers are sent when the field is left (or Enter), not per key; a field
// left because the selection changed is still sent, to what was selected.
//
// A new selection keeps the panel's elements and changes only their values
// (whiteboard#48): each field's draft belongs to the selection it was typed
// for (DraftScope), so it's sent there, not to what's selected now.
import * as React from "react";
import { Button } from "@ui-sdk/react/button";
import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { Input } from "@ui-sdk/react/input";
import { Radio, RadioGroup } from "@ui-sdk/react/radio";
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectTrigger, SelectValue } from "@ui-sdk/react/select";
import { Textarea } from "@ui-sdk/react/textarea";
import { CheckIcon, ChevronDownIcon, PlusIcon, XIcon } from "lucide-react";
import { useBoard, who, type BoardHandle, type LineLook } from "./BoardView";
import { blockColors, blockLabel, blockType, checkProps, type Schema } from "./catalog";
import { subscribeTypes, typesStamp } from "./custom-types";
import { findItem, type BoardDoc, type DocBlock, type DocFrame, type DocItem, type DocLink, type DocStroke, type ListKey } from "./document";
import { inkColor, inkColors, inkWidths, tokenWidth } from "./ink";
import type { DocPatch, LiveBoard } from "./live";
import { merge3 } from "./text-merge";
import "./props-panel.css";

type BoardApi = BoardHandle["api"];

/** One selected thing, as the document has it. */
type Target = { id: string; key: ListKey; item: DocItem };

type PropsPanelProps = {
  live: LiveBoard;
  /** The board as Go has it. */
  doc: BoardDoc | null;
  /** The canvas's selection: blocks, frames and strokes, by id (usePropsSelection's store)… */
  selection?: Selection;
  /** …or as a list. */
  selected?: readonly string[];
  /** A line picked out on its own, if any. */
  link: string | null;
  /** Pick a line (from a block's list of lines). */
  onPickLink: (id: string) => void;
  /** Select these blocks (from a line's ends). */
  onSelect: (ids: string[]) => void;
  /** Whose a change is: "person", or the agent using the window. */
  source?: () => string;
};

/** What's selected, as document items; a picked line wins. */
function targetsOf(doc: BoardDoc | null, selected: readonly string[], link: string | null): Target[] {
  if (!doc) return [];
  const ids = link ? [link] : selected;
  const out: Target[] = [];
  for (const id of ids) {
    const found = findItem(doc, id);
    if (found) out.push({ id, key: found.key, item: found.item });
  }
  return out;
}

const noSelection = createSelection();

/**
 * The selection, followed as a transition: a click shows its block selected
 * in the frame it happens, and the panel catches up in the frames after,
 * where React can split its work, so a click never waits on the panel
 * (whiteboard#42).
 */
function useFollowed(selection: Selection) {
  const [ids, setIds] = React.useState(selection.get);
  React.useEffect(() => {
    setIds(selection.get());
    return selection.subscribe(() => React.startTransition(() => setIds(selection.get())));
  }, [selection]);
  return ids;
}

/**
 * The panel, drawn again only when its own props change. The window renders
 * on every key typed in a block, and drawing the panel's form again then
 * (some 75 components for a sticky) cost frames in WebView2 at 238 Hz; the
 * board's document doesn't change while typing, so the panel's props don't
 * either (whiteboard#52). The window keeps `source` and the selection's
 * callbacks steady for it.
 */
const PropsPanel = React.memo(function PropsPanel({ live, doc, selection, selected, link, onPickLink, onSelect, source }: PropsPanelProps) {
  // AI-built block types (custom-types.ts) can arrive after the first draw:
  // draw again then, so their blocks get their own form.
  React.useSyncExternalStore(subscribeTypes, typesStamp, typesStamp);
  const ids = useFollowed(selection ?? noSelection);
  const targets = targetsOf(doc, selection ? ids : (selected ?? []), link);
  const open = targets.length > 0;
  // While it slides away it keeps showing what it showed.
  const last = React.useRef<Target[]>([]);
  if (open) last.current = targets;
  const shown = open ? targets : last.current;
  const send = React.useCallback<Send>((build) => live.update(build, { source: source?.() ?? "person" }), [live, source]);
  return (
    <aside
      data-slot="props-panel"
      className="frost"
      aria-label="Properties"
      aria-keyshortcuts="F6"
      data-open={open ? "" : undefined}
      inert={!open}
      onWheel={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {doc && shown.length > 0 && (
        <PanelBody
          // Not keyed by the selection: a new selection changes the fields' values
          // in place, and each draft knows what it was typed for (DraftScope).
          doc={doc}
          targets={shown}
          send={send}
          onPickLink={onPickLink}
          onSelect={onSelect}
        />
      )}
    </aside>
  );
});

/**
 * Sends one change. It's built from the board as it is when it goes, after
 * what's pending (typing in a block, an edit just before), never from the
 * board as the panel last drew it, so it can't put back what changed since.
 */
type Send = (build: (doc: BoardDoc) => DocPatch[]) => Promise<boolean>;

/** Each target as the document has it now; gone ones are left out. */
const now = (doc: BoardDoc, targets: Target[]): Target[] =>
  targets.flatMap((t) => {
    const found = findItem(doc, t.id);
    return found ? [{ id: t.id, key: found.key, item: found.item }] : [];
  });

type BodyProps = {
  doc: BoardDoc;
  targets: Target[];
  send: Send;
  onPickLink: (id: string) => void;
  onSelect: (ids: string[]) => void;
};

/**
 * What's selected, as one string of ids: what a field's draft was typed for.
 * When it changes, a draft from before is sent with the change it was typed
 * into, and per-selection notes (a refused change, a bad number) clear.
 */
const DraftScope = React.createContext("");

/** State that belongs to one selection: it reads as `initial` once the selection changes. */
function useScoped<T>(initial: T): [T, (v: T) => void] {
  const scope = React.useContext(DraftScope);
  const [held, setHeld] = React.useState({ scope, value: initial });
  return [held.scope === scope ? held.value : initial, (value: T) => setHeld({ scope, value })];
}

function PanelBody({ doc, targets, send, onPickLink, onSelect }: BodyProps) {
  const scope = targets.map((t) => t.id).join(" ");
  const [held, setHeld] = React.useState<{ scope: string; text: string } | null>(null);
  const error = held?.scope === scope ? held.text : null;
  const setError = (text: string | null) => setHeld(text === null ? null : { scope, text });
  const kinds = new Set(targets.map((t) => t.key));
  const kind = kinds.size === 1 ? targets[0].key : null;
  const one = targets.length === 1 ? targets[0] : null;
  const run: Send = async (build) => {
    setError(null);
    try {
      return await send(build);
    } catch (err) {
      // A change the schema refuses isn't sent; say why.
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };
  return (
    <DraftScope.Provider value={scope}>
      <header data-slot="props-panel-header">
        <h2>{title(targets)}</h2>
        {targets.length > 1 && <p>Changes go to all {targets.length}.</p>}
        <p>F6 moves between the board and here.</p>
      </header>
      {(kind === "blocks" || kind === "frames") && (
        <SchemaSection targets={targets} send={run} />
      )}
      {kind === "links" && one && <LinkSection doc={doc} link={one.item as DocLink} send={run} onSelect={onSelect} />}
      {kind === "ink" && <InkSection targets={targets} send={run} />}
      {(kind === "blocks" || kind === "frames") && <BoxSection targets={targets} send={run} />}
      {kind === "blocks" && doc.frames.length > 0 && <FrameSection doc={doc} targets={targets} send={run} />}
      <LockSection targets={targets} send={run} />
      {one && (one.key === "blocks" || one.key === "frames") && <LinesSection doc={doc} id={one.id} onPickLink={onPickLink} />}
      {error && (
        <p role="alert" data-slot="props-panel-error">
          {error}
        </p>
      )}
      <WhoSection targets={targets} />
    </DraftScope.Provider>
  );
}

// ── names ──────────────────────────────────────────────────────────────

const kindNames: Record<ListKey, [string, string]> = {
  blocks: ["block", "blocks"],
  frames: ["frame", "frames"],
  ink: ["ink stroke", "ink strokes"],
  links: ["line", "lines"],
};

/** "Sticky note", "Frame", "Line", or "3 selected: 2 sticky notes, 1 card". */
function title(targets: Target[]) {
  const name = (t: Target) =>
    t.key === "blocks" ? (blockType((t.item as DocBlock).type)?.label ?? (t.item as DocBlock).type) : kindNames[t.key][0];
  if (targets.length === 1) {
    const n = name(targets[0]);
    return n.charAt(0).toUpperCase() + n.slice(1);
  }
  const counts = new Map<string, number>();
  for (const t of targets) counts.set(name(t), (counts.get(name(t)) ?? 0) + 1);
  const parts = [...counts].map(([n, c]) => `${c} ${c === 1 ? n.toLowerCase() : plural(n.toLowerCase())}`);
  return `${targets.length} selected: ${parts.join(", ")}`;
}

const plural = (n: string) => (n.endsWith("s") ? n : `${n}s`);

/** A field's name, from its key: "multi" → "Multi", "fromPort" → "From port". */
function fieldName(key: string) {
  if (key === "color") return "Colour";
  const words = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]/g, " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// ── values shared by several targets ───────────────────────────────────

/** Several targets that don't agree on a value. */
const MIXED = Symbol("mixed");
type Shared<T> = T | typeof MIXED;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The one value every target has, or MIXED. */
function shared<T>(values: T[]): Shared<T> {
  return values.every((v) => same(v, values[0])) ? values[0] : MIXED;
}

// ── props, from the schema ─────────────────────────────────────────────

/** A target's props, as its catalog type has them; a frame's name and colour are props too. */
function propsOf(t: Target): Record<string, unknown> {
  if (t.key === "frames") {
    const f = t.item as DocFrame;
    return { name: f.name, ...(f.color ? { color: f.color } : {}) };
  }
  return (t.item as DocBlock).props ?? {};
}

const typeOf = (t: Target) => (t.key === "frames" ? "frame" : (t.item as DocBlock).type);

/** The fields every target's type has, with the same schema: one type's fields, or what several share. */
function sharedFields(targets: Target[]): [string, Schema][] {
  const schemas = [...new Set(targets.map(typeOf))].map((type) => blockType(type)?.props);
  if (schemas.some((s) => !s?.properties)) return [];
  const [first, ...rest] = schemas as Schema[];
  // The same field: the same keywords, whatever each type says about it.
  const bare = (s: Schema) => JSON.stringify(s, (k, v) => (k === "description" ? undefined : v));
  return Object.entries(first.properties!).filter(([k, s]) =>
    rest.every((r) => r.properties?.[k] && bare(r.properties[k]) === bare(s)),
  );
}

/** A target's patch for new props. */
function propsPatch(t: Target, props: Record<string, unknown>): DocPatch {
  if (t.key === "frames") return { id: t.id, name: String(props.name ?? ""), color: (props.color as string | undefined) || undefined };
  return { id: t.id, props };
}

function SchemaSection({ targets, send }: { targets: Target[]; send: Send }) {
  const fields = sharedFields(targets);
  const required = new Set(targets.flatMap((t) => blockType(typeOf(t))?.props.required ?? []));
  if (!fields.length) {
    return targets.length > 1 ? null : (
      <section data-slot="props-panel-section">
        <p data-slot="props-panel-note">This block's type isn't in the catalog, so its props can't be edited here.</p>
      </section>
    );
  }
  // Sets one field on every target, each from its own value, checked against its schema first.
  const set = (key: string, next: (was: unknown) => unknown) =>
    send((doc) =>
      now(doc, targets).map((t) => {
        const props = { ...propsOf(t) };
        const was = props[key];
        const v = next(was);
        if (v === undefined) delete props[key];
        else props[key] = v;
        const err = checkProps(typeOf(t), props);
        if (err) throw new Error(`${blockLabel(typeOf(t), propsOf(t))}: ${err.replace(/^props\./, "")}`);
        const patch = propsPatch(t, props);
        // Typed text says what it was made on, so the board merges it with
        // what lands before it does (Go's textmerge.go).
        if (isTyped(next) && typeof was === "string" && typeof v === "string") patch.textBase = { [t.key === "frames" ? "name" : key]: was };
        return patch;
      }),
    );
  const label = targets.length === 1 ? blockLabel(typeOf(targets[0]), propsOf(targets[0])) : "selection";
  return (
    <section data-slot="props-panel-section" aria-label="Props">
      {fields.map(([key, schema]) => (
        <SchemaField
          key={key}
          name={fieldName(key)}
          label={`${fieldName(key)} of ${label}`}
          schema={schema}
          required={required.has(key)}
          value={shared(targets.map((t) => propsOf(t)[key]))}
          many={targets.length > 1}
          onChange={(next) => set(key, next)}
        />
      ))}
    </section>
  );
}

type FieldProps = {
  name: string;
  /** Its accessible name: the field and what it belongs to. */
  label: string;
  schema: Schema;
  required: boolean;
  value: Shared<unknown>;
  /** Several targets: a list of text adds and removes on each instead of replacing. */
  many?: boolean;
  /** An item of a list: a list of text in it is cells, like a table row, not words. */
  nested?: boolean;
  /** Changes the value, from what each target has. */
  onChange: (next: (was: unknown) => unknown) => Promise<boolean>;
};

/** One field of a schema, picked by its keywords. */
function SchemaField(props: FieldProps) {
  const { schema } = props;
  if (schema.type === "string" && schema.enum) {
    if (schema.enum.every((v) => blockColors.includes(v))) return <ColorField {...props} />;
    return <EnumField {...props} />;
  }
  if (schema.type === "string") return <TextField {...props} />;
  if (schema.type === "number" || schema.type === "integer") return <NumberField {...props} />;
  if (schema.type === "boolean") return <BoolField {...props} />;
  if (schema.type === "array" && schema.items?.type === "string" && !schema.items.enum) {
    return props.nested ? <CellsField {...props} /> : <WordsField {...props} />;
  }
  if (schema.type === "array" && schema.items) return <ListField {...props} />;
  if (schema.type === "object" && schema.properties) return <ObjectField {...props} />;
  return <JsonField {...props} />;
}

/** A field's frame: its name over its control, with a note when the targets differ. */
function Row({ name, mixed, children, htmlFor }: { name: string; mixed?: boolean; children: React.ReactNode; htmlFor?: string }) {
  return (
    <div data-slot="props-panel-row">
      <label data-slot="props-panel-label" htmlFor={htmlFor}>
        {name}
        {mixed && <span data-slot="props-panel-mixed"> (mixed)</span>}
      </label>
      {children}
    </div>
  );
}

/**
 * A field's text while it's edited: shown in place of the value, sent when
 * the field is left, and still sent if the field goes away mid-edit or the
 * selection changes under it, to what it was typed for. After it's sent it
 * stays until the value comes back.
 */
function useDraft(value: string, commit: (text: string, base: string) => void) {
  const scope = React.useContext(DraftScope);
  // base: the field's text when typing in it began, for the merge with what changed since (text-merge.ts).
  const [held, setDraft] = React.useState<{ text: string; sent: boolean; scope: string; base: string } | null>(null);
  // A draft from another selection isn't this one's.
  const draft = held && held.scope === scope ? held : null;
  // The draft and commit as last drawn: the commit is the one made with the
  // targets the draft was typed for.
  const latest = React.useRef<{ draft: typeof draft; commit: typeof commit }>({ draft: null, commit });
  React.useLayoutEffect(() => {
    // The selection changed: a draft typed before it goes to what it was typed for.
    const { draft: d, commit: c } = latest.current;
    if (d && d.scope !== scope) {
      if (!d.sent) c(d.text, d.base);
      setDraft(null);
    }
  }, [scope]);
  // After the effect above, so that it still sees the last selection's.
  React.useLayoutEffect(() => {
    latest.current = { draft, commit };
  });
  React.useEffect(() => {
    setDraft((d) => (d?.sent ? null : d));
  }, [value]);
  React.useEffect(
    () => () => {
      const { draft: d, commit: c } = latest.current;
      if (d && !d.sent) c(d.text, d.base);
    },
    [],
  );
  return {
    text: draft ? draft.text : value,
    /** Typed and not yet sent: Ctrl+Z is the field's own until then (routes/Whiteboard.tsx). */
    dirty: !!draft && !draft.sent,
    edit: (text: string) => setDraft({ text, sent: false, scope, base: draft && !draft.sent ? draft.base : value }),
    done: () => {
      if (!draft || draft.sent) return;
      if (draft.text === value) setDraft(null);
      else {
        setDraft({ ...draft, sent: true });
        commit(draft.text, draft.base);
      }
    },
    /** Sends what's typed and empties the field, for a field that adds (a tag). */
    flush: () => {
      if (draft && !draft.sent) commit(draft.text, draft.base);
      setDraft(null);
    },
    cancel: () => setDraft(null),
  };
}

const useId = () => React.useId().replaceAll(":", "");

/** A field's change marked as typed text, made on base. */
function typedText<F extends (was: unknown) => unknown>(base: string, f: F): F {
  return Object.assign(f, { typedFrom: base });
}
const isTyped = (f: unknown) => typeof (f as { typedFrom?: unknown }).typedFrom === "string";

function TextField({ name, label, schema, required, value, nested, onChange }: FieldProps) {
  const id = useId();
  const mixed = value === MIXED;
  const draft = useDraft(mixed || typeof value !== "string" ? "" : value, (text, base) => {
    // An optional field left empty is taken away. What was typed merges with
    // what changed in the field since typing began, so someone else's words
    // typed meanwhile stay (whiteboard#65).
    void onChange(
      typedText(base, (was) => (text === "" && !required ? undefined : typeof was === "string" && !mixed ? merge3(base, was, text) : text)),
    );
  });
  // Long text gets a text area; a line, a title or a table cell a field.
  const long = !nested && (schema.maxLength === undefined || schema.maxLength > 1000);
  const common = {
    id,
    "aria-label": label,
    maxLength: schema.maxLength,
    placeholder: mixed ? "Mixed" : undefined,
    value: draft.text,
    "data-dirty": draft.dirty ? "" : undefined,
    onValueChange: (text: string) => draft.edit(text),
    onBlur: () => draft.done(),
  };
  return (
    <Row name={name} mixed={mixed} htmlFor={id}>
      {long ? (
        <Textarea
          {...common}
          rows={3}
          onKeyDown={(e: React.KeyboardEvent) => {
            // Ctrl+Enter keeps it; Escape takes the edit back.
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) draft.done();
            if (e.key === "Escape") draft.cancel();
          }}
        />
      ) : (
        <Input
          {...common}
          onKeyDown={(e: React.KeyboardEvent) => {
            if (e.key === "Enter") draft.done();
            if (e.key === "Escape") draft.cancel();
          }}
        />
      )}
    </Row>
  );
}

function NumberField({ name, label, schema, required, value, onChange }: FieldProps) {
  const id = useId();
  const mixed = value === MIXED;
  const [invalid, setInvalid] = useScoped(false);
  const draft = useDraft(mixed || typeof value !== "number" ? "" : String(value), (text) => {
    if (text.trim() === "") {
      if (!required) void onChange(() => undefined);
      return;
    }
    let n = Number(text);
    if (!Number.isFinite(n)) return setInvalid(true);
    if (schema.type === "integer") n = Math.round(n);
    if (schema.minimum !== undefined) n = Math.max(schema.minimum, n);
    if (schema.maximum !== undefined) n = Math.min(schema.maximum, n);
    setInvalid(false);
    void onChange(() => n);
  });
  return (
    <Row name={name} mixed={mixed} htmlFor={id}>
      <NumberInput id={id} label={label} draft={draft} min={schema.minimum} max={schema.maximum} mixed={mixed} invalid={invalid} />
    </Row>
  );
}

function NumberInput({
  id,
  label,
  draft,
  min,
  max,
  mixed,
  invalid,
}: {
  id: string;
  label: string;
  draft: ReturnType<typeof useDraft>;
  min?: number;
  max?: number;
  mixed?: boolean;
  invalid?: boolean;
}) {
  return (
    <Input
      id={id}
      type="number"
      inputMode="decimal"
      aria-label={label}
      aria-invalid={invalid || undefined}
      min={min}
      max={max}
      placeholder={mixed ? "Mixed" : undefined}
      value={draft.text}
      data-dirty={draft.dirty ? "" : undefined}
      onValueChange={(text: string) => draft.edit(text)}
      onBlur={() => draft.done()}
      onKeyDown={(e: React.KeyboardEvent) => {
        if (e.key === "Enter") draft.done();
        if (e.key === "Escape") draft.cancel();
      }}
    />
  );
}

// The panel's ticks stay in the page unchecked (UI SDK hides them), so a new
// selection that ticks or unticks a box changes no element (whiteboard#48).
function BoolField({ name, label, value, onChange }: FieldProps) {
  const mixed = value === MIXED;
  return (
    <div data-slot="props-panel-row" data-inline="">
      <Checkbox
        aria-label={label}
        checked={mixed ? "indeterminate" : value === true}
        onCheckedChange={(checked) => void onChange(() => checked === true)}
      >
        <CheckboxIndicator keepMounted>
          <CheckIcon aria-hidden="true" />
        </CheckboxIndicator>
      </Checkbox>
      <span data-slot="props-panel-label">
        {name}
        {mixed && <span data-slot="props-panel-mixed"> (mixed)</span>}
      </span>
    </div>
  );
}

const NONE = "__none__";

function EnumField({ name, label, schema, required, value, onChange }: FieldProps) {
  const mixed = value === MIXED;
  const current = mixed ? "" : typeof value === "string" ? value : NONE;
  const options = [...(required ? [] : [NONE]), ...schema.enum!];
  return (
    <Row name={name} mixed={mixed}>
      <Pick
        label={label}
        value={current}
        options={options.map((v) => ({ value: v, label: v === NONE ? "Default" : fieldName(v) }))}
        onPick={(v) => void onChange(() => (v === NONE ? undefined : v))}
      />
    </Row>
  );
}

/** A choice of a few options, as UI SDK's Select. */
function Pick({
  label,
  value,
  options,
  onPick,
}: {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onPick: (value: string) => void;
}) {
  return (
    <Select value={value || null} onValueChange={(v) => v != null && onPick(String(v))}>
      <SelectTrigger aria-label={label}>
        <SelectValue placeholder="Mixed">{options.find((o) => o.value === value)?.label}</SelectValue>
        <ChevronDownIcon aria-hidden="true" />
      </SelectTrigger>
      <SelectContent className="frost">
        {options.map((o) => (
          <SelectItem key={o.value} value={o.value}>
            {o.label}
            <SelectItemIndicator>
              <CheckIcon aria-hidden="true" />
            </SelectItemIndicator>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function ColorField({ name, label, schema, value, onChange }: FieldProps) {
  const mixed = value === MIXED;
  return (
    <Row name={name} mixed={mixed}>
      <Swatches
        label={label}
        colors={schema.enum!}
        value={mixed || typeof value !== "string" ? "" : value}
        onColor={(c) => void onChange(() => c)}
      />
    </Row>
  );
}

function Swatches({ label, colors, value, onColor }: { label: string; colors: readonly string[]; value: string; onColor: (c: string) => void }) {
  return (
    <RadioGroup
      aria-label={label}
      data-part="block-swatches"
      data-slot="props-panel-swatches"
      value={value || null}
      onValueChange={(next) => next != null && onColor(String(next))}
    >
      {colors.map((c) => (
        <Radio key={c} value={c} aria-label={fieldName(c)} title={fieldName(c)} data-color={c} />
      ))}
    </RadioGroup>
  );
}

/**
 * A list of words, like tags. With several targets it shows the words they
 * all have; adding one adds it to each, removing one removes it from each.
 */
function WordsField({ name, label, schema, value, many, onChange }: FieldProps) {
  const id = useId();
  const words = value === MIXED ? [] : Array.isArray(value) ? (value as string[]) : [];
  const max = schema.items?.maxLength;
  // A word half-typed is a draft: if the selection changes, it's added to what it was typed for.
  const draft = useDraft("", (text) => {
    const word = max ? text.trim().slice(0, max) : text.trim();
    if (!word) return;
    void onChange((was) => {
      const list = Array.isArray(was) ? (was as string[]) : [];
      return list.includes(word) ? list : [...list, word];
    });
  });
  const add = () => draft.flush();
  return (
    <Row name={name} mixed={value === MIXED && !many} htmlFor={id}>
      <ul data-slot="props-panel-words" aria-label={label}>
        {(many && value === MIXED ? [] : words).map((w) => (
          <li key={w}>
            <span>{w}</span>
            <Button
              aria-label={`Remove ${w} from ${label}`}
              title={`Remove ${w}`}
              onClick={() => void onChange((was) => (Array.isArray(was) ? (was as string[]).filter((x) => x !== w) : was))}
            >
              <XIcon aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>
      <Input
        id={id}
        aria-label={`Add to ${label}`}
        placeholder={many ? "Add to each" : "Add, then Enter"}
        maxLength={max}
        value={draft.text}
        data-dirty={draft.dirty ? "" : undefined}
        onValueChange={(t: string) => (t ? draft.edit(t) : draft.cancel())}
        onKeyDown={(e: React.KeyboardEvent) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            add();
          }
        }}
        onBlur={add}
      />
    </Row>
  );
}

/** A list of text inside a list, like a table row: one field per cell. */
function CellsField({ label, schema, value, onChange }: FieldProps) {
  const cells = Array.isArray(value) ? (value as unknown[]) : [];
  return (
    <div data-slot="props-panel-cells" role="group" aria-label={label}>
      {cells.map((cell, i) => (
        <TextField
          key={i}
          name=""
          label={`${label}, cell ${i + 1}`}
          schema={schema.items!}
          required
          nested
          value={cell}
          onChange={(next) =>
            onChange((was) => {
              const l = Array.isArray(was) ? [...was] : [];
              l[i] = next(l[i]);
              return l;
            })
          }
        />
      ))}
    </div>
  );
}

/** A schema's least value: what a new list item starts as. */
function emptyOf(s: Schema | undefined, like?: unknown): unknown {
  switch (s?.type) {
    case "string":
      return s.enum ? s.enum[0] : s.minLength ? "New" : "";
    case "number":
    case "integer":
      return s.minimum ?? 0;
    case "boolean":
      return false;
    case "array":
      // A row of a table: as long as the row before it.
      return Array.isArray(like) ? like.map((x) => emptyOf(s.items, x)) : [];
    case "object": {
      const o: Record<string, unknown> = {};
      for (const r of s.required ?? []) o[r] = emptyOf(s.properties?.[r]);
      return o;
    }
  }
  return null;
}

/** A list of things, like checklist items, poll options or table rows: each one's fields, a remove, and Add. */
function ListField({ name, label, schema, value, onChange }: FieldProps) {
  if (value === MIXED) {
    return (
      <Row name={name} mixed>
        <p data-slot="props-panel-note">Different in each: select one to edit its {name.toLowerCase()}.</p>
      </Row>
    );
  }
  const list = Array.isArray(value) ? value : [];
  const items = schema.items!;
  const canAdd = schema.maxItems === undefined || list.length < schema.maxItems;
  const canRemove = schema.minItems === undefined || list.length > schema.minItems;
  const at = (i: number, next: (was: unknown) => unknown) =>
    onChange((was) => {
      const l = Array.isArray(was) ? [...was] : [];
      l[i] = next(l[i]);
      return l;
    });
  return (
    <fieldset data-slot="props-panel-list">
      <legend data-slot="props-panel-label">{name}</legend>
      <ol>
        {list.map((item, i) => (
          <li key={i}>
            <div data-slot="props-panel-item">
              <SchemaField
                name={`${i + 1}`}
                label={`${label}, ${i + 1}`}
                schema={items}
                required
                nested
                value={item}
                onChange={(next) => at(i, next)}
              />
            </div>
            {canRemove && (
              <Button
                aria-label={`Remove ${i + 1} from ${label}`}
                title="Remove"
                data-slot="props-panel-remove"
                onClick={() => void onChange((was) => (Array.isArray(was) ? was.filter((_, j) => j !== i) : was))}
              >
                <XIcon aria-hidden="true" />
              </Button>
            )}
          </li>
        ))}
      </ol>
      {canAdd && (
        <Button
          aria-label={`Add to ${label}`}
          onClick={() =>
            void onChange((was) => {
              const l = Array.isArray(was) ? was : [];
              return [...l, emptyOf(items, l[l.length - 1])];
            })
          }
        >
          <PlusIcon aria-hidden="true" />
          Add
        </Button>
      )}
    </fieldset>
  );
}

/** An object's fields, each from its schema. */
function ObjectField({ name, label, schema, value, onChange }: FieldProps) {
  const obj = value !== MIXED && value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const required = new Set(schema.required ?? []);
  return (
    <div data-slot="props-panel-object" role="group" aria-label={label}>
      {Object.entries(schema.properties!).map(([k, s]) => (
        <SchemaField
          key={k}
          name={fieldName(k)}
          label={`${fieldName(k)}, ${label}`}
          schema={s}
          required={required.has(k)}
          value={value === MIXED ? MIXED : obj[k]}
          onChange={(next) =>
            onChange((was) => {
              const o = { ...(was && typeof was === "object" ? (was as Record<string, unknown>) : {}) };
              const v = next(o[k]);
              if (v === undefined) delete o[k];
              else o[k] = v;
              return o;
            })
          }
        />
      ))}
      {name && null}
    </div>
  );
}

/** A field whose schema has no form here: its JSON, sent when left if it parses. */
function JsonField({ name, label, required, value, onChange }: FieldProps) {
  const id = useId();
  const [bad, setBad] = useScoped(false);
  const draft = useDraft(value === MIXED || value === undefined ? "" : JSON.stringify(value, null, 2), (text) => {
    if (!text.trim()) {
      if (!required) void onChange(() => undefined);
      return;
    }
    try {
      const v = JSON.parse(text);
      setBad(false);
      void onChange(() => v);
    } catch {
      setBad(true);
    }
  });
  return (
    <Row name={`${name} (JSON)`} mixed={value === MIXED} htmlFor={id}>
      <Textarea
        id={id}
        aria-label={label}
        aria-invalid={bad || undefined}
        rows={3}
        value={draft.text}
        data-dirty={draft.dirty ? "" : undefined}
        onValueChange={(t: string) => draft.edit(t)}
        onBlur={() => draft.done()}
      />
    </Row>
  );
}

// ── the rest of an item ────────────────────────────────────────────────

function BoxSection({ targets, send }: { targets: Target[]; send: Send }) {
  const boxes = targets.map((t) => t.item as DocBlock | DocFrame);
  const turnable = targets.every((t) => t.key === "blocks");
  const field = (key: "x" | "y" | "w" | "h" | "rotation", name: string, min?: number, max?: number) => (
    <BoxField
      key={key}
      name={name}
      label={`${name}${targets.length > 1 ? " of the selection" : ""}`}
      value={shared(boxes.map((b) => (key === "rotation" ? ((b as DocBlock).rotation ?? 0) : b[key])))}
      min={min}
      max={max}
      onSet={(n) => send(() => targets.map((t) => ({ id: t.id, [key]: key === "rotation" && n === 0 ? undefined : n })))}
    />
  );
  return (
    <section data-slot="props-panel-section" aria-label="Position and size">
      <div data-slot="props-panel-grid">
        {field("x", "X")}
        {field("y", "Y")}
        {field("w", "Width", 8)}
        {field("h", "Height", 8)}
        {turnable && field("rotation", "Rotation", -360, 360)}
      </div>
    </section>
  );
}

function BoxField({
  name,
  label,
  value,
  min,
  max,
  onSet,
}: {
  name: string;
  label: string;
  value: Shared<number>;
  min?: number;
  max?: number;
  onSet: (n: number) => Promise<boolean>;
}) {
  const id = useId();
  const mixed = value === MIXED;
  const draft = useDraft(mixed ? "" : String(Math.round(value * 100) / 100), (text) => {
    let n = Number(text);
    if (text.trim() === "" || !Number.isFinite(n)) return;
    if (min !== undefined) n = Math.max(min, n);
    if (max !== undefined) n = Math.min(max, n);
    void onSet(n);
  });
  return (
    <Row name={name} mixed={mixed} htmlFor={id}>
      <NumberInput id={id} label={label} draft={draft} min={min} max={max} mixed={mixed} />
    </Row>
  );
}

function FrameSection({ doc, targets, send }: { doc: BoardDoc; targets: Target[]; send: Send }) {
  const value = shared(targets.map((t) => (t.item as DocBlock).frame ?? ""));
  return (
    <section data-slot="props-panel-section">
      <Row name="Frame" mixed={value === MIXED}>
        <Pick
          label="Frame it sits in"
          value={value === MIXED ? "" : value || NONE}
          options={[{ value: NONE, label: "No frame" }, ...doc.frames.map((f) => ({ value: f.id, label: f.name || f.id }))]}
          onPick={(v) => void send(() => targets.map((t) => ({ id: t.id, frame: v === NONE ? undefined : v })))}
        />
      </Row>
    </section>
  );
}

function LockSection({ targets, send }: { targets: Target[]; send: Send }) {
  const value = shared(targets.map((t) => !!(t.item as { locked?: boolean }).locked));
  return (
    <section data-slot="props-panel-section">
      <div data-slot="props-panel-row" data-inline="">
        <Checkbox
          aria-label="Locked"
          aria-description="A locked item can't be moved, resized or deleted on the canvas until it's unlocked."
          checked={value === MIXED ? "indeterminate" : value}
          onCheckedChange={(checked) => void send(() => targets.map((t) => ({ id: t.id, locked: checked === true ? true : undefined })))}
        >
          <CheckboxIndicator keepMounted>
            <CheckIcon aria-hidden="true" />
          </CheckboxIndicator>
        </Checkbox>
        <span data-slot="props-panel-label">
          Locked
          {value === MIXED && <span data-slot="props-panel-mixed"> (mixed)</span>}
        </span>
      </div>
    </section>
  );
}

// The pen widths' values, read from their tokens once: reading a token is a
// computed-style read, which makes the browser restyle what changed first,
// and the panel draws again on every selection (whiteboard#42).
let penWidthValues: { token: string; name: string; fallback: number; value: number }[] | undefined;
const penWidths = () => (penWidthValues ??= inkWidths.map((w) => ({ ...w, value: tokenWidth(w.token, w.fallback) })));

function InkSection({ targets, send }: { targets: Target[]; send: Send }) {
  const strokes = targets.map((t) => t.item as DocStroke);
  const color = shared(strokes.map((s) => s.color));
  const width = shared(strokes.map((s) => s.width));
  const widths = penWidths();
  return (
    <section data-slot="props-panel-section" aria-label="Ink">
      <Row name="Colour" mixed={color === MIXED}>
        <RadioGroup
          aria-label="Ink colour"
          data-slot="props-panel-ink"
          value={color === MIXED ? null : color}
          onValueChange={(c) => c != null && void send(() => targets.map((t) => ({ id: t.id, color: String(c) })))}
        >
          {inkColors.map((c) => (
            <Radio key={c.token} value={c.token} aria-label={c.name} title={c.name} style={{ background: inkColor(c.token) }} />
          ))}
        </RadioGroup>
      </Row>
      <Row name="Width" mixed={width === MIXED}>
        <Pick
          label="Ink width"
          value={width === MIXED ? "" : String(widths.find((w) => w.value === width)?.value ?? width)}
          options={[
            ...widths.map((w) => ({ value: String(w.value), label: `${w.name} (${w.value})` })),
            ...(width !== MIXED && !widths.some((w) => w.value === width) ? [{ value: String(width), label: String(width) }] : []),
          ]}
          onPick={(v) => void send(() => targets.map((t) => ({ id: t.id, width: Number(v) })))}
        />
      </Row>
    </section>
  );
}

/** A line's style: its link's props, as board.connect's style describes them. */
type LinkStyle = { start?: string; end?: string; dash?: string; color?: string };

function LinkSection({ doc, link, send, onSelect }: { doc: BoardDoc; link: DocLink; send: Send; onSelect: (ids: string[]) => void }) {
  const style = (link.props ?? {}) as LinkStyle;
  const setStyle = (key: keyof LinkStyle, v: string | undefined) =>
    send((doc) => {
      const was = findItem(doc, link.id)?.item as DocLink | undefined;
      if (!was) return [];
      const props: Record<string, unknown> = { ...was.props };
      if (v === undefined) delete props[key];
      else props[key] = v;
      return [{ id: link.id, props: Object.keys(props).length ? props : undefined }];
    });
  const end = (id: string) => {
    const found = findItem(doc, id);
    if (!found) return id;
    if (found.key === "frames") return `Frame: ${(found.item as DocFrame).name}`;
    if (found.key === "blocks") return blockLabel((found.item as DocBlock).type, (found.item as DocBlock).props);
    return id;
  };
  const labelId = useId();
  const draft = useDraft(link.label ?? "", (text, base) =>
    void send((d) => {
      // Merged with what changed in the label since typing began, as the board will.
      const was = ((findItem(d, link.id)?.item as DocLink | undefined)?.label ?? "") as string;
      const label = merge3(base, was, text);
      return [{ id: link.id, label: label.trim() ? label : undefined, textBase: { label: was } }];
    }),
  );
  return (
    <section data-slot="props-panel-section" aria-label="Line">
      <div data-slot="props-panel-ends">
        <Button onClick={() => onSelect([link.from])} title="Select this end">
          From {end(link.from)}
        </Button>
        <Button onClick={() => onSelect([link.to])} title="Select this end">
          To {end(link.to)}
        </Button>
      </div>
      <Row name="Label" htmlFor={labelId}>
        <Textarea
          id={labelId}
          aria-label="Line label"
          maxLength={2000}
          rows={2}
          placeholder="Write on the line"
          value={draft.text}
          data-dirty={draft.dirty ? "" : undefined}
          onValueChange={(t: string) => draft.edit(t)}
          onBlur={() => draft.done()}
          onKeyDown={(e: React.KeyboardEvent) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              draft.done();
            }
            if (e.key === "Escape") draft.cancel();
          }}
        />
      </Row>
      <div data-slot="props-panel-grid">
        <Row name="Start">
          <Pick
            label="Line start"
            value={style.start === "arrow" ? "arrow" : "none"}
            options={[
              { value: "none", label: "Plain" },
              { value: "arrow", label: "Arrow" },
            ]}
            onPick={(v) => void setStyle("start", v === "arrow" ? "arrow" : undefined)}
          />
        </Row>
        <Row name="End">
          <Pick
            label="Line end"
            value={style.end === "arrow" ? "arrow" : "none"}
            options={[
              { value: "none", label: "Plain" },
              { value: "arrow", label: "Arrow" },
            ]}
            onPick={(v) => void setStyle("end", v === "arrow" ? "arrow" : undefined)}
          />
        </Row>
      </div>
      <Row name="Dash">
        <Pick
          label="Line dash"
          value={style.dash === "dashed" || style.dash === "dotted" ? style.dash : "solid"}
          options={[
            { value: "solid", label: "Solid" },
            { value: "dashed", label: "Dashed" },
            { value: "dotted", label: "Dotted" },
          ]}
          onPick={(v) => void setStyle("dash", v === "solid" ? undefined : v)}
        />
      </Row>
      <Row name="Colour">
        <div data-slot="props-panel-inline">
          <Swatches label="Line colour" colors={blockColors} value={style.color ?? ""} onColor={(c) => void setStyle("color", c)} />
          {style.color && (
            <Button aria-label="Line colour: default" title="Default colour" onClick={() => void setStyle("color", undefined)}>
              <XIcon aria-hidden="true" />
            </Button>
          )}
        </div>
      </Row>
    </section>
  );
}

/** A block's lines, each a button that picks it, so lines are reachable from the keyboard. */
function LinesSection({ doc, id, onPickLink }: { doc: BoardDoc; id: string; onPickLink: (id: string) => void }) {
  const lines = doc.links.filter((l) => l.from === id || l.to === id);
  const name = (other: string) => {
    const found = findItem(doc, other);
    if (found?.key === "blocks") return blockLabel((found.item as DocBlock).type, (found.item as DocBlock).props);
    if (found?.key === "frames") return `Frame: ${(found.item as DocFrame).name}`;
    return other;
  };
  return (
    // Stays in the page, hidden, for a block with no lines, so going from one
    // with lines to one without changes no element but the lines (whiteboard#48).
    <section data-slot="props-panel-section" aria-label="Lines" hidden={!lines.length}>
      <h3 data-slot="props-panel-label">Lines</h3>
      <ul data-slot="props-panel-lines">
        {lines.map((l) => (
          <li key={l.id}>
            <Button onClick={() => onPickLink(l.id)} title="Edit this line">
              {l.from === id ? `To ${name(l.to)}` : `From ${name(l.from)}`}
              {l.label ? ` (${l.label})` : ""}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function WhoSection({ targets }: { targets: Target[] }) {
  const names = (key: "createdBy" | "updatedBy") => [
    ...new Set(targets.map((t) => (t.item as { createdBy?: string; updatedBy?: string })[key]).filter((s): s is string => !!s).map(who)),
  ];
  const made = names("createdBy");
  const changed = names("updatedBy");
  if (!made.length && !changed.length) return null;
  return (
    <footer data-slot="props-panel-who">
      {/* Both lines stay in the page and hide when empty: a line put in or
          taken out restyles the whole board (UI SDK's :has() rules), and
          "Last changed by" first shows on the first change to an agent's block. */}
      <p hidden={!made.length}>
        Made by <strong>{made.join(", ")}</strong>
      </p>
      <p hidden={!changed.length}>
        Last changed by <strong>{changed.join(", ")}</strong>
      </p>
    </footer>
  );
}

/**
 * The canvas's selection, kept outside React state: the panel follows it, and
 * nothing else in the window renders when it changes (whiteboard#42).
 */
type Selection = {
  get(): readonly string[];
  subscribe(listener: () => void): () => void;
  set(ids: readonly string[]): void;
};

function createSelection(): Selection {
  let ids: readonly string[] = [];
  const listeners = new Set<() => void>();
  return {
    get: () => ids,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(next) {
      if (next.length === ids.length && next.every((id, i) => id === ids[i])) return;
      ids = next;
      for (const l of listeners) l();
    },
  };
}

/** Hands the board's api to the window's selection. Render it inside <Board>. */
function BoardApiInto({ to }: { to: React.MutableRefObject<BoardApi | null> }) {
  const api = useBoard();
  React.useLayoutEffect(() => {
    to.current = api;
    return () => {
      if (to.current === api) to.current = null;
    };
  }, [api, to]);
  return null;
}

/**
 * The window's selection for the canvas and the panel together: the
 * canvas's blocks or one picked line. Spread `board` on <Board>, render
 * `bridge` inside it, spread `panel` on <PropsPanel>, and put
 * `onPointerDownCapture` on what holds them, so a press elsewhere on the
 * board lets go of a line.
 *
 * The board keeps its own selection (it isn't controlled) and the panel hears
 * of it through a store, so a click on a block renders the board's parts that
 * change and the panel, not the window: a controlled selection made UI SDK
 * check every block, port and handle on the board on each click, and the
 * window rendering again rewrote the fields of the gallery and toolbars inside
 * the board, which restyles all of it (whiteboard#42).
 */
function usePropsSelection(doc: BoardDoc | null) {
  const [selection] = React.useState(createSelection);
  const api = React.useRef<BoardApi | null>(null);
  const [link, setLink] = React.useState<string | null>(null);
  const linkNow = React.useRef(link);
  linkNow.current = link;
  const pickLink = React.useCallback((id: string) => {
    api.current?.select([]);
    selection.set([]);
    setLink(id);
  }, [selection]);
  const onSelectedChange = React.useCallback(
    (next: string[]) => {
      selection.set(next);
      if (next.length && linkNow.current !== null) setLink(null);
    },
    [selection],
  );
  const onSelect = React.useCallback((ids: string[]) => {
    setLink(null);
    api.current?.select(ids);
  }, []);
  const links = doc?.links;
  const looks = React.useMemo(() => new Map((links ?? []).map((l) => [l.id, lineLook(l)])), [links]);
  const look = React.useCallback((id: string) => looks.get(id), [looks]);
  const [bridge] = React.useState(() => <BoardApiInto to={api} />);
  return {
    board: {
      onSelectedChange,
      selectedLine: link,
      onLinePress: pickLink,
      lineLook: look,
    },
    bridge,
    panel: {
      selection,
      link,
      onPickLink: pickLink,
      onSelect,
    },
    // F6 hops from the board to the panel and back, so the keyboard reaches it
    // without tabbing past every block.
    onKeyDownCapture: (e: React.KeyboardEvent) => {
      if (e.key !== "F6" || e.altKey || e.ctrlKey || e.metaKey) return;
      const root = e.currentTarget as HTMLElement;
      const panel = root.querySelector<HTMLElement>('[data-slot="props-panel"]');
      if (!panel?.hasAttribute("data-open")) return;
      e.preventDefault();
      e.stopPropagation();
      if (panel.contains(e.target as Node)) {
        const back =
          root.querySelector<HTMLElement>('[data-slot="board-block"][data-selected]') ?? root.querySelector<HTMLElement>('[data-slot="board"]');
        back?.focus();
      } else {
        panel.querySelector<HTMLElement>(focusable)?.focus();
      }
    },
    onPointerDownCapture: (e: React.PointerEvent) => {
      const t = e.target as Element;
      if (link && t.closest?.('[data-slot="board"]') && !t.closest('[data-slot="board-line-hit"]')) setLink(null);
    },
  };
}

/** What can take focus in the panel, in order. */
const focusable = 'input:not([disabled]), textarea:not([disabled]), button:not([disabled]):not([tabindex="-1"]), [role="radio"][tabindex="0"], [tabindex="0"]';

/** How a link's line looks on the canvas: its label and style. */
function lineLook(l: DocLink): LineLook | undefined {
  const s = (l.props ?? {}) as LinkStyle;
  if (!l.label && !l.props && !l.locked) return undefined;
  return {
    label: l.label,
    start: s.start === "arrow" ? "arrow" : undefined,
    end: s.end === "arrow" ? "arrow" : undefined,
    dash: s.dash === "dashed" || s.dash === "dotted" ? s.dash : undefined,
    color: typeof s.color === "string" && blockColors.includes(s.color) ? s.color : undefined,
    locked: l.locked || undefined,
  };
}

export { lineLook, PropsPanel, SchemaField, sharedFields, targetsOf, usePropsSelection, type PropsPanelProps };
