// fakewhisper stands in for whisper-server.exe in the engine's tests. The
// file "mode" next to it says how it behaves: "gpu" says it put the model
// on the GPU (as the CUDA build does) and serves, "nogpu" serves without
// saying so, "exit" quits at once. /inference answers with the mode, so a
// test can tell which build transcribed (and "+vad" after it when started
// with the voice detector). It writes the language it was started in (-l)
// to "started-lang" and each request's language field to "asked-lang",
// next to it, and appends each request's vad field (one line, "" when
// unset) to "asked-vad".
package main

import (
	"flag"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

func main() {
	port := flag.String("port", "", "")
	flag.String("host", "", "")
	flag.String("m", "", "")
	flag.String("t", "", "")
	lang := flag.String("l", "", "")
	flag.String("nth", "", "")
	flag.String("public", "", "")
	flag.Bool("nt", false, "")
	flag.Bool("suppress-nst", false, "")
	vad := flag.Bool("vad", false, "")
	flag.String("vm", "", "")
	flag.String("vp", "", "")
	flag.Parse()
	exe, _ := os.Executable()
	raw, _ := os.ReadFile(filepath.Join(filepath.Dir(exe), "mode"))
	mode := strings.TrimSpace(string(raw))
	dir := filepath.Dir(exe)
	_ = os.WriteFile(filepath.Join(dir, "started-lang"), []byte(*lang), 0o644)
	switch mode {
	case "exit":
		os.Exit(1)
	case "gpu":
		fmt.Fprintln(os.Stderr, "whisper_backend_init_gpu: using CUDA0 backend")
	}
	answer := mode
	if *vad {
		answer += "+vad"
	}
	http.HandleFunc("/inference", func(w http.ResponseWriter, r *http.Request) {
		_ = os.WriteFile(filepath.Join(dir, "asked-lang"), []byte(r.FormValue("language")), 0o644)
		if f, err := os.OpenFile(filepath.Join(dir, "asked-vad"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
			fmt.Fprintln(f, r.FormValue("vad"))
			_ = f.Close()
		}
		fmt.Fprintf(w, `{"text":%q}`, answer)
	})
	_ = http.ListenAndServe("127.0.0.1:"+*port, nil)
}
