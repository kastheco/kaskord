"""films docs/demo.html into docs/assets/demo.webp and demo-still.webp.

python3 scripts/film-demo.py [path to geist.ttf]
needs playwright, pillow and chromium.
"""
import asyncio
import base64
import io
import shutil
import sys
from pathlib import Path

from PIL import Image
from playwright.async_api import async_playwright

docs = Path(__file__).parent.parent / 'docs'
fps = 24


async def main():
    async with async_playwright() as play:
        browser = await play.chromium.launch(executable_path=shutil.which('chromium'))
        page = await browser.new_page(viewport={'width': 1000, 'height': 566}, device_scale_factor=1.8)
        await page.goto((docs / 'demo.html').as_uri())
        if len(sys.argv) > 1:
            font = base64.b64encode(Path(sys.argv[1]).read_bytes()).decode()
            await page.add_style_tag(content=f'@font-face{{font-family:Geist;src:url(data:font/ttf;base64,{font});font-weight:100 900}}')
            await page.evaluate('document.fonts.load("16px Geist")')
        window = page.locator('#window')

        async def frame(seconds):
            await page.evaluate(f'renderAt({seconds})')
            return await window.screenshot(omit_background=True)

        frames, last = [], None
        for index in range(int(await page.evaluate('window.length_') * fps)):
            shot = await frame(index / fps)
            if shot == last:
                frames[-1][1] += 1
            else:
                frames.append([Image.open(io.BytesIO(shot)).convert('RGBA'), 1])
            last = shot
        Image.open(io.BytesIO(await frame(12))).save(docs / 'assets/demo-still.webp', quality=92, method=6)
        frames[0][0].save(
            docs / 'assets/demo.webp', save_all=True, append_images=[image for image, _ in frames[1:]],
            duration=[round(count * 1000 / fps) for _, count in frames], loop=0, quality=82, method=4, allow_mixed=True,
        )
        print(len(frames), 'frames')
        await browser.close()


asyncio.run(main())
