# proffie-llm

Fine-tune an LLM to generate [ProffieOS](https://pod.hubbe.net/) lightsaber blade styles from natural language.

ProffieOS styles are deeply nested C++ template expressions (`StylePtr<Layers<...>>`) that control LED behavior on custom lightsaber boards. The [fett263 Style Library](https://www.fett263.com/fett263-proffieOS7-style-library.html) is a web-based generator that produces these styles from dropdown selections. This project reverse-engineers that generator to build a training dataset, then annotates it with natural language descriptions for LLM fine-tuning.

## Pipeline

### 1. Generate styles

`generate_styles.js` loads the fett263 site locally via [jsdom](https://github.com/jsdom/jsdom) and calls the site's own JS functions to produce style code with stratified sampling:

- **Tier 1 (atomic):** Every base style with defaults + every individual effect option at least once (~1K)
- **Tier 2 (pairwise):** Random base + 2-3 non-default effect layers (~60% of remaining budget)
- **Tier 3 (full):** Random base + all layers randomized (~40% of remaining budget)

```bash
npm install

# First run auto-downloads site files to .cache/
node generate_styles.js --target 50000 --seed 42

# Quick test (20 samples)
node generate_styles.js --test --seed 42
```

Options:
| Flag | Default | Description |
|------|---------|-------------|
| `--target N` | 50000 | Total samples to generate |
| `--seed N` | timestamp | Reproducible random seed |
| `--workers N` | CPU count (max 8) | Parallel worker threads |
| `--test` | - | Tiny run for validation |
| `--refresh` | - | Re-download site files |

Output: `styles/*.txt`, each containing a metadata comment block + `StylePtr<...>()` code.

### 2. Annotate with natural language

`annotate.py` sends each style to an LLM (via [LiteLLM](https://github.com/BerriAI/litellm)) to generate a natural language description of what the style does. It strips default/boilerplate effects so the LLM only describes what's distinctive.

```bash
pip install litellm

# Test on 3 files to validate prompt quality
python annotate.py --test 3 --model claude-haiku-4-5-20251001

# Full run
python annotate.py --model claude-haiku-4-5-20251001

# Local model via Ollama
python annotate.py --model ollama/qwen2.5-14b

# Groq free tier
python annotate.py --model groq/llama-3.3-70b-versatile
```

Options:
| Flag | Default | Description |
|------|---------|-------------|
| `--model` | required | LiteLLM model identifier |
| `--test N` | - | Only annotate first N files |
| `--concurrency N` | 20 | Parallel API calls |
| `--output PATH` | `dataset.jsonl` | Output file |
| `--overwrite` | - | Start fresh instead of resuming |

Output: `dataset.jsonl` with one JSON object per line:
```json
{
  "style_file": "Ahsoka_Tano_0ecfea8d.txt",
  "description": "Give me an Ahsoka Tano blade with a DUNE shield clash and random pulse emitter effect",
  "style_code": "StylePtr<Layers<...>>()",
  "base_style": "Ahsoka Tano",
  "non_default_effects": ["Clash Effect: DUNE Shield Clash", "Emitter Effect: Random Pulse"]
}
```

### 3. Fine-tune

The `dataset.jsonl` is ready for fine-tuning with any framework (HuggingFace PEFT/TRL, Axolotl, etc.). Each record has:
- `description` as the training input (natural language request)
- `style_code` as the training target (ProffieOS style code)

## How it works

The fett263 style library is a client-side JavaScript application. Two JS files (`library-7-3-2-18p.js` and `base-library-7-3-2-13p.js`) contain all the style generation logic, operating entirely on DOM elements. The generator:

1. Downloads the site's HTML page and JS files (cached in `.cache/`)
2. Inlines the JS into the HTML and strips CDN scripts (jQuery, analytics)
3. Loads the result in jsdom with script execution enabled
4. Enumerates all 349 base styles from 41 style group `<select>` elements
5. For each sample: sets form values, calls the site's initialization functions, then extracts the generated `StylePtr` code and metadata comment via the same path as the site's "Get Style" button

The style code is composed of ~15 independent layers (base, ignition, retraction, clash, lockup, blast, swing, preon, emitter, etc.). Each layer has dozens of options, creating ~300M+ possible combinations. Stratified sampling ensures coverage without exhaustive enumeration.

## File overview

| File | Description |
|------|-------------|
| `generate_styles.js` | Style generator with tiered sampling and parallel workers |
| `annotate.py` | LLM-agnostic annotation script via LiteLLM |
| `example.txt` | Reference output format from the fett263 site |
| `library-7-3-2-18p.js` | fett263 main library (effects, UI, style assembly) |
| `base-library-7-3-2-13p.js` | fett263 base library (237 base blade styles) |
| `.cache/` | Auto-downloaded site files |
| `styles/` | Generated style .txt files |
| `dataset.jsonl` | Annotated training data |

## Requirements

- Node.js 18+
- Python 3.10+
- An API key for your chosen LLM provider (for annotation step), or a local model via Ollama/vLLM
