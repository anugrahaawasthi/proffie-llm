#!/usr/bin/env python3
"""
Annotate ProffieOS style files with natural language descriptions using LiteLLM.
Works with any LiteLLM-supported model (Claude, OpenAI, Groq, Ollama, etc.).

Usage:
    pip install litellm

    # Test on 3 files first
    python annotate.py --test 3 --model claude-haiku-4-5-20251001

    # Full run with Claude Haiku
    python annotate.py --model claude-haiku-4-5-20251001

    # Local model via Ollama
    python annotate.py --model ollama/qwen2.5-14b

    # Groq (free tier)
    python annotate.py --model groq/llama-3.3-70b-versatile

    # Control concurrency
    python annotate.py --model claude-haiku-4-5-20251001 --concurrency 50

Output: dataset.jsonl with one JSON object per line:
    {"style_file": "...", "description": "...", "style_code": "...", "metadata": {...}}
"""

import argparse
import asyncio
import json
import os
import re
import sys
from pathlib import Path

STYLES_DIR = Path(__file__).parent / "styles"
OUTPUT_FILE = Path(__file__).parent / "dataset.jsonl"

SYSTEM_PROMPT = """\
You are converting structured ProffieOS lightsaber style configurations into natural \
language requests that a user might type when asking for a custom lightsaber blade style.

Rules:
- Write a single request (1-3 sentences) as if you are a user describing what they want.
- Be varied: sometimes brief ("Ahsoka Tano style with spark tip ignition"), sometimes \
detailed ("I want a blade inspired by Ahsoka Tano that uses a spark tip ignition effect, \
responsive clash with wave, and a force boost fire swing on the cutting edge").
- Focus on the BASE STYLE name and any NON-DEFAULT effects. The defaults (Standard \
Ignition, Standard Retraction, Real Clash V1, default lockup/drag/melt) are implied \
and should NOT be mentioned unless they differ.
- Use natural phrasing, not technical parameter names. Say "spark tip ignition" not \
"SparkTip Ignition [Color: IgnitionColorArg]".
- Mention colors only if they seem distinctive (not generic BaseColorArg).
- Do NOT include the StylePtr code in your response.
- Do NOT wrap your response in quotes.
- Vary your tone: casual, formal, terse, detailed — mix it up across requests."""

DEFAULTS = {
    "Standard Ignition",
    "Standard Retraction",
    "Real Clash V1",
    "Blast Wave (Random)",
    "Intensity AudioFlicker",
    "Strobing AudioFlicker",
    "Intensity Sparking Drag",
    "Intensity Melt",
}


def parse_style_file(filepath: Path) -> dict | None:
    """Parse a style .txt file into metadata + code."""
    text = filepath.read_text(encoding="utf-8")

    # Split comment block from code
    match = re.match(r"/\*(.+?)\*/\s*(StylePtr<.+)", text, re.DOTALL)
    if not match:
        return None

    comment = match.group(1).strip()
    code = match.group(2).strip()

    # Extract base style name
    base_match = re.search(r"Base Style: (.+)", comment)
    base_style = base_match.group(1).strip() if base_match else "Unknown"

    # Extract non-default effects
    effects = []
    for line in comment.split("\n"):
        line = line.strip()
        # Look for "Effect: Value [Color: ...]" lines
        eff_match = re.match(r"(\w[\w\s]*Effect):\s*(.+?)(?:\s*\[Color:.*)?$", line)
        if eff_match:
            name, value = eff_match.group(1), eff_match.group(2).strip()
            # Strip trailing [Color: ...] if present
            value = re.sub(r"\s*\[Color:.*$", "", value)
            if value not in DEFAULTS and value != "0":
                effects.append(f"{name}: {value}")

    return {
        "file": filepath.name,
        "comment": comment,
        "code": code,
        "base_style": base_style,
        "non_default_effects": effects,
    }


def build_user_prompt(parsed: dict) -> str:
    """Build the user message for the LLM."""
    parts = [f"Base Style: {parsed['base_style']}"]
    if parsed["non_default_effects"]:
        parts.append("Non-default effects:")
        for eff in parsed["non_default_effects"]:
            parts.append(f"  - {eff}")
    else:
        parts.append("All effects are defaults (standard ignition/retraction, real clash, etc.)")
    return "\n".join(parts)


async def annotate_one(record: dict, model: str, sem: asyncio.Semaphore) -> dict | None:
    """Annotate a single record via LiteLLM."""
    import litellm

    async with sem:
        try:
            resp = await litellm.acompletion(
                model=model,
                max_tokens=200,
                temperature=0.9,
                messages=[
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": build_user_prompt(record)},
                ],
            )
            description = resp.choices[0].message.content.strip()
            return {
                "style_file": record["file"],
                "description": description,
                "style_code": record["code"],
                "base_style": record["base_style"],
                "non_default_effects": record["non_default_effects"],
            }
        except Exception as e:
            print(f"  Error on {record['file']}: {e}", file=sys.stderr)
            return None


async def run(args):
    # Parse all style files
    files = sorted(STYLES_DIR.glob("*.txt"))
    if not files:
        print(f"No .txt files found in {STYLES_DIR}/")
        sys.exit(1)

    records = []
    for f in files:
        parsed = parse_style_file(f)
        if parsed:
            records.append(parsed)

    if args.test:
        records = records[: args.test]

    # Load existing results for resume support
    done = set()
    if args.output.exists() and not args.overwrite:
        with open(args.output) as f:
            for line in f:
                obj = json.loads(line)
                done.add(obj["style_file"])
        records = [r for r in records if r["file"] not in done]
        if done:
            print(f"Resuming: {len(done)} already done, {len(records)} remaining.")

    if not records:
        print("All records already annotated.")
        return

    print(f"Annotating {len(records)} styles with {args.model} (concurrency={args.concurrency})...\n")

    sem = asyncio.Semaphore(args.concurrency)
    tasks = [annotate_one(r, args.model, sem) for r in records]

    completed = 0
    errors = 0

    with open(args.output, "a") as out:
        for coro in asyncio.as_completed(tasks):
            result = await coro
            if result:
                out.write(json.dumps(result) + "\n")
                completed += 1
            else:
                errors += 1

            total = completed + errors
            if total % 100 == 0 or total == len(records):
                print(f"  [{total}/{len(records)}] {completed} ok, {errors} errors")

    print(f"\nDone. {completed} annotated, {errors} errors. Output: {args.output}")


def main():
    parser = argparse.ArgumentParser(description="Annotate ProffieOS styles with natural language")
    parser.add_argument("--model", required=True, help="LiteLLM model identifier")
    parser.add_argument("--test", type=int, metavar="N", help="Only process first N files")
    parser.add_argument("--concurrency", type=int, default=20, help="Max concurrent API calls")
    parser.add_argument("--output", type=Path, default=OUTPUT_FILE, help="Output JSONL file")
    parser.add_argument("--overwrite", action="store_true", help="Overwrite output file instead of resuming")
    args = parser.parse_args()

    asyncio.run(run(args))


if __name__ == "__main__":
    main()
