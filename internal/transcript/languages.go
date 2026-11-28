package transcript

import "sort"

// The language whisper transcribes in. Each person picks it for their own
// mic (the call card's Language setting); it is fixed for every line, so a
// short line is never guessed as another language. LanguageAuto lets
// whisper guess per line, which goes wrong on short lines ("Yeah, it's
// done" came out as Danish in a call).
const (
	LanguageEnglish = "en"
	LanguageAuto    = "auto"
	DefaultLanguage = LanguageEnglish
)

// Language is one language the speech model knows.
type Language struct {
	Code string `json:"code"` // whisper's code ("en"), or LanguageAuto
	Name string `json:"name"` // in English ("German")
}

// whisperLanguages is whisper's own list (whisper.cpp's g_lang), by code.
var whisperLanguages = map[string]string{
	"en": "English", "zh": "Chinese", "de": "German", "es": "Spanish", "ru": "Russian",
	"ko": "Korean", "fr": "French", "ja": "Japanese", "pt": "Portuguese", "tr": "Turkish",
	"pl": "Polish", "ca": "Catalan", "nl": "Dutch", "ar": "Arabic", "sv": "Swedish",
	"it": "Italian", "id": "Indonesian", "hi": "Hindi", "fi": "Finnish", "vi": "Vietnamese",
	"he": "Hebrew", "uk": "Ukrainian", "el": "Greek", "ms": "Malay", "cs": "Czech",
	"ro": "Romanian", "da": "Danish", "hu": "Hungarian", "ta": "Tamil", "no": "Norwegian",
	"th": "Thai", "ur": "Urdu", "hr": "Croatian", "bg": "Bulgarian", "lt": "Lithuanian",
	"la": "Latin", "mi": "Maori", "ml": "Malayalam", "cy": "Welsh", "sk": "Slovak",
	"te": "Telugu", "fa": "Persian", "lv": "Latvian", "bn": "Bengali", "sr": "Serbian",
	"az": "Azerbaijani", "sl": "Slovenian", "kn": "Kannada", "et": "Estonian", "mk": "Macedonian",
	"br": "Breton", "eu": "Basque", "is": "Icelandic", "hy": "Armenian", "ne": "Nepali",
	"mn": "Mongolian", "bs": "Bosnian", "kk": "Kazakh", "sq": "Albanian", "sw": "Swahili",
	"gl": "Galician", "mr": "Marathi", "pa": "Punjabi", "si": "Sinhala", "km": "Khmer",
	"sn": "Shona", "yo": "Yoruba", "so": "Somali", "af": "Afrikaans", "oc": "Occitan",
	"ka": "Georgian", "be": "Belarusian", "tg": "Tajik", "sd": "Sindhi", "gu": "Gujarati",
	"am": "Amharic", "yi": "Yiddish", "lo": "Lao", "uz": "Uzbek", "fo": "Faroese",
	"ht": "Haitian Creole", "ps": "Pashto", "tk": "Turkmen", "nn": "Nynorsk", "mt": "Maltese",
	"sa": "Sanskrit", "lb": "Luxembourgish", "my": "Myanmar", "bo": "Tibetan", "tl": "Tagalog",
	"mg": "Malagasy", "as": "Assamese", "tt": "Tatar", "haw": "Hawaiian", "ln": "Lingala",
	"ha": "Hausa", "ba": "Bashkir", "jw": "Javanese", "su": "Sundanese",
}

// Languages is what the Language setting offers: English, then Auto, then
// whisper's other languages by name.
func Languages() []Language {
	out := make([]Language, 0, len(whisperLanguages))
	for code, name := range whisperLanguages {
		if code != LanguageEnglish {
			out = append(out, Language{code, name})
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return append([]Language{{LanguageEnglish, "English"}, {LanguageAuto, "Auto (can get short lines wrong)"}}, out...)
}

// NormalizeLanguage is lang if whisper knows it (or it is LanguageAuto),
// else DefaultLanguage.
func NormalizeLanguage(lang string) string {
	if _, ok := whisperLanguages[lang]; ok || lang == LanguageAuto {
		return lang
	}
	return DefaultLanguage
}
