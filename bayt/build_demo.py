#!/usr/bin/env python3
"""Build dist/bayt-demo.html: public/index.html with window.BAYT_DEMO=true,
fully self-contained (icons inlined as data URIs, no manifest), works from file://."""
import base64
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent
SRC = ROOT / "public" / "index.html"
OUT = ROOT / "dist" / "bayt-demo.html"


def data_uri(name: str) -> str:
    raw = (ROOT / "public" / name).read_bytes()
    return "data:image/png;base64," + base64.b64encode(raw).decode("ascii")


def replace_once(html: str, old: str, new: str) -> str:
    if html.count(old) != 1:
        raise SystemExit(f"build_demo: marker not found exactly once: {old[:60]!r}")
    return html.replace(old, new)


def main() -> int:
    html = SRC.read_text(encoding="utf-8")
    html = replace_once(html, '<link rel="manifest" href="/manifest.webmanifest"><!--BAYT_MANIFEST-->', "")
    html = replace_once(html, '<link rel="apple-touch-icon" href="/icon-180.png"><!--BAYT_TOUCH_ICON-->',
                        f'<link rel="apple-touch-icon" href="{data_uri("icon-180.png")}">')
    html = replace_once(html, '<link rel="icon" type="image/png" href="/icon-192.png"><!--BAYT_FAVICON-->',
                        f'<link rel="icon" type="image/png" href="{data_uri("icon-180.png")}">')
    html = replace_once(html, "<!--BAYT_DEMO_INJECT-->", "<script>window.BAYT_DEMO=true;</script>")
    html = replace_once(html, "<title>بيتنا</title>", "<title>بيتنا — نسخة تجريبية</title>")
    for bad in ('src="/', 'href="/'):
        if bad in html:
            raise SystemExit(f"build_demo: absolute path left in demo: {bad}")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(html, encoding="utf-8")
    print(f"wrote {OUT} ({OUT.stat().st_size // 1024} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
