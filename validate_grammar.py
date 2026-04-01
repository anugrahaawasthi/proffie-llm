#!/usr/bin/env python3
"""
Validate proffie.gbnf in two ways:
  1. GBNF syntax check via llama-cpp-python (same parser used at inference)
  2. Structural match check: parse real style files against an equivalent grammar

Usage:
    pip install llama-cpp-python lark
    python validate_grammar.py
    python validate_grammar.py --styles-dir styles/ --sample 20
"""

import argparse
import sys
from pathlib import Path

GRAMMAR_FILE = Path(__file__).parent / "proffie.gbnf"
STYLES_DIR = Path(__file__).parent / "styles"

# Equivalent grammar in Lark (EBNF) for structural testing without needing a model.
# Must stay in sync with proffie.gbnf.
LARK_GRAMMAR = r"""
start: "StylePtr<" value ">()"

value: integer | name

name: IDENT suffix?

suffix: "::" IDENT
      | "<" value_list? ">"

value_list: value ("," value)*

integer: /-?[0-9]+/

IDENT: /[a-zA-Z][a-zA-Z0-9_]*/

%ignore /\n/
"""


def check_gbnf_syntax():
    """Validate proffie.gbnf using llama-cpp-python's grammar parser."""
    try:
        from llama_cpp import LlamaGrammar
    except ImportError:
        print("SKIP llama-cpp-python not installed (pip install llama-cpp-python)")
        return None

    try:
        LlamaGrammar.from_file(str(GRAMMAR_FILE))
        print("OK   proffie.gbnf parses without errors (llama-cpp-python)")
        return True
    except Exception as e:
        print(f"FAIL proffie.gbnf grammar syntax error: {e}")
        return False


def check_style_files(styles_dir: Path, sample: int):
    """Parse real style files against the Lark grammar to confirm structural correctness."""
    try:
        from lark import Lark, exceptions
    except ImportError:
        print("SKIP lark not installed (pip install lark)")
        return None

    import re

    parser = Lark(LARK_GRAMMAR, parser="earley")

    files = sorted(styles_dir.glob("*.txt"))
    if not files:
        print(f"SKIP no .txt files found in {styles_dir}")
        return None

    if sample:
        import random
        random.seed(0)
        files = random.sample(files, min(sample, len(files)))

    ok = fail = 0
    for f in files:
        text = f.read_text(encoding="utf-8")
        # Extract just the StylePtr<...>() line
        match = re.search(r"(StylePtr<.+?\(\))", text, re.DOTALL)
        if not match:
            fail += 1
            print(f"FAIL {f.name}: could not extract StylePtr code")
            continue

        code = match.group(1).strip().rstrip(",")
        try:
            parser.parse(code)
            ok += 1
        except exceptions.UnexpectedInput as e:
            fail += 1
            print(f"FAIL {f.name}: {e}")

    total = ok + fail
    print(f"{'OK  ' if fail == 0 else 'WARN'} {ok}/{total} style files match grammar structure")
    return fail == 0


def main():
    parser = argparse.ArgumentParser(description="Validate proffie.gbnf")
    parser.add_argument("--styles-dir", type=Path, default=STYLES_DIR)
    parser.add_argument("--sample", type=int, default=50, help="Number of style files to test (0=all)")
    args = parser.parse_args()

    print(f"Grammar: {GRAMMAR_FILE}\n")

    results = []
    results.append(check_gbnf_syntax())
    results.append(check_style_files(args.styles_dir, args.sample))

    results = [r for r in results if r is not None]
    if not results:
        print("\nNo checks ran — install llama-cpp-python and/or lark.")
        sys.exit(1)

    sys.exit(0 if all(results) else 1)


if __name__ == "__main__":
    main()
