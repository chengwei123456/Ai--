"""在自包含实验页执行固定 Playwright 用例，并保留失败截图证据。"""

import asyncio
import html
import time
from pathlib import Path
from typing import Any

from playwright.async_api import Error as PlaywrightError
from playwright.async_api import async_playwright


ARTIFACT_DIR = Path(__file__).resolve().parents[2] / "data" / "artifacts"
ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)


class BrowserExecutionError(RuntimeError):
    """浏览器本身启动或执行失败；不得伪装成业务断言失败。"""


DEMO_PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>AgentCanvas 隔离实验页</title><style>
body{font:16px system-ui,sans-serif;margin:40px;color:#25352c;background:#f7faf7}
button{padding:10px 16px;margin-right:8px;cursor:pointer}#notice{margin-top:24px;padding:16px;border-left:4px solid #4c9b6c;background:white;min-height:24px;transition:opacity .25s}
#notice[hidden]{display:none}#notice.leaving{opacity:0}
</style></head><body><h1>提示计时实验</h1>
<button id="first">收藏成功</button><button id="second">订阅成功</button>
<div id="notice" role="status" aria-live="polite" hidden></div>
<script>
const notice=document.querySelector('#notice');
const restartOnClick=__RESTART__;
const durationMs=__DURATION__;
let closeTimer=null,removeTimer=null;
function show(message){
  if(restartOnClick){clearTimeout(closeTimer);clearTimeout(removeTimer);notice.classList.remove('leaving');}
  notice.textContent=message;notice.hidden=false;
  closeTimer=setTimeout(()=>{notice.classList.add('leaving');removeTimer=setTimeout(()=>{notice.hidden=true;notice.classList.remove('leaving');},250);},durationMs);
}
document.querySelector('#first').addEventListener('click',()=>show('已收藏'));
document.querySelector('#second').addEventListener('click',()=>show('已订阅'));
</script></body></html>"""


FIXED_TESTS = ("T1", "T2", "T3", "T4", "T5")


async def run_browser_suite(proposal: dict[str, Any], run_id: str, attempt: int) -> dict[str, Any]:
    """运行全部固定必测；模型不能移除用例，也不能把工具异常算作失败证据。"""
    restart_on_click = proposal.get("restart_on_click") is True
    duration_ms = proposal.get("duration_ms", 3000)
    if isinstance(duration_ms, bool) or not isinstance(duration_ms, int):
        duration_ms = 3000
    duration_ms = max(300, min(15000, duration_ms))
    page_html = DEMO_PAGE.replace("__RESTART__", "true" if restart_on_click else "false").replace(
        "__DURATION__", str(duration_ms)
    )

    started = time.perf_counter()
    results: list[dict[str, Any]] = []
    try:
        async with async_playwright() as playwright:
            browser = await _launch_browser(playwright)
            try:
                for test_id in FIXED_TESTS:
                    page = await browser.new_page()
                    try:
                        await page.clock.install()
                        await page.set_content(page_html, wait_until="domcontentloaded")
                        # 加载完成后冻结虚拟时间，避免浏览器真实运行耗时挤占临界时间断言。
                        now_ms = await page.evaluate("Date.now()")
                        await page.clock.pause_at(now_ms / 1000)
                        passed, expected, actual = await _run_case(page, test_id, duration_ms)
                        screenshot = None
                        if not passed:
                            screenshot_path = ARTIFACT_DIR / f"{run_id}-{attempt}-{test_id}.png"
                            await page.screenshot(path=str(screenshot_path), full_page=True)
                            screenshot = str(screenshot_path.relative_to(ARTIFACT_DIR.parent))
                        results.append(
                            {
                                "case_id": test_id,
                                "passed": passed,
                                "expected": expected,
                                "actual": actual,
                                "screenshot": screenshot,
                            }
                        )
                    finally:
                        await page.close()
            finally:
                await browser.close()
    except (PlaywrightError, OSError, asyncio.TimeoutError) as exc:
        raise BrowserExecutionError(f"Playwright 执行异常：{type(exc).__name__}") from exc

    failed = [item for item in results if not item["passed"]]
    return {
        "passed": not failed,
        "results": results,
        "failures": [
            {
                "case_id": item["case_id"],
                "expected": item["expected"],
                "actual": item["actual"],
                "screenshot": item["screenshot"],
            }
            for item in failed
        ],
        "duration_ms": round((time.perf_counter() - started) * 1000),
    }


async def _launch_browser(playwright):
    """优先复用 Windows 已安装的 Edge/Chrome，找不到时使用 Playwright Chromium。"""
    for channel in ("msedge", "chrome"):
        try:
            return await playwright.chromium.launch(channel=channel, headless=True)
        except PlaywrightError:
            continue
    try:
        return await playwright.chromium.launch(headless=True)
    except PlaywrightError as exc:
        raise BrowserExecutionError(
            "没有可用的浏览器；请在 backend 目录运行 `uv run playwright install chromium`"
        ) from exc


async def _run_case(page, test_id: str, duration_ms: int) -> tuple[bool, str, str]:
    notice = page.locator("#notice")
    if test_id == "T1":
        await page.locator("#first").click()
        await page.clock.run_for(duration_ms + 249)
        visible_before_close = await notice.is_visible()
        await page.clock.run_for(1)
        visible_after_close = await notice.is_visible()
        return (
            visible_before_close and not visible_after_close,
            f"{duration_ms}ms 前可见，{duration_ms + 250}ms 后关闭",
            f"提前关闭={not visible_before_close}，到期后仍可见={visible_after_close}",
        )

    if test_id == "T2":
        await page.locator("#first").click()
        await page.clock.run_for(100)
        await page.locator("#second").click()
        await page.clock.run_for(100)
        await page.locator("#first").click()
        latest_text = await notice.inner_text()
        await page.clock.run_for(duration_ms - 1)
        visible_at_latest_deadline = await notice.is_visible() and not await notice.evaluate(
            "element => element.classList.contains('leaving')"
        )
        await page.clock.run_for(251)
        closed_after_latest_deadline = not await notice.is_visible()
        return (
            latest_text == "已收藏" and visible_at_latest_deadline and closed_after_latest_deadline,
            "仅保留最后一条内容，且计时从最后一次点击重置",
            f"文案={latest_text!r}，到期前可见={visible_at_latest_deadline}，到期后关闭={closed_after_latest_deadline}",
        )

    if test_id == "T3":
        await page.locator("#first").click()
        await page.clock.run_for(duration_ms + 100)
        await page.locator("#second").click()
        text_after_second_click = await notice.inner_text()
        await page.clock.run_for(duration_ms - 1)
        visible_at_second_deadline = await notice.is_visible() and not await notice.evaluate(
            "element => element.classList.contains('leaving')"
        )
        await page.clock.run_for(251)
        closed_after_second_deadline = not await notice.is_visible()
        return (
            text_after_second_click == "已订阅" and visible_at_second_deadline and closed_after_second_deadline,
            "淡出期间点击后重置完整计时",
            f"文案={text_after_second_click!r}，新计时到期前可见={visible_at_second_deadline}，到期后关闭={closed_after_second_deadline}",
        )

    if test_id == "T4":
        await page.locator("#first").click()
        await page.clock.run_for(1700)
        await page.locator("#second").click()
        await page.clock.run_for(max(0, duration_ms - 1700))
        still_visible_at_old_deadline = await notice.is_visible() and not await notice.evaluate(
            "element => element.classList.contains('leaving')"
        )
        return (
            still_visible_at_old_deadline,
            "旧定时器不能在第二次点击的新计时到期前关闭提示",
            f"旧定时器到期边界仍可见={still_visible_at_old_deadline}",
        )

    if test_id == "T5":
        for index, button in enumerate(("#first", "#second", "#first")):
            if index:
                await page.clock.run_for(duration_ms + 100)
            await page.locator(button).click()
        final_text = await notice.inner_text()
        await page.clock.run_for(duration_ms + 251)
        finally_closed = not await notice.is_visible()
        return (
            final_text == "已收藏" and finally_closed,
            "连续在淡出期触发时最后一条内容正确并最终关闭",
            f"最终文案={final_text!r}，最终关闭={finally_closed}",
        )

    raise ValueError(f"未知的固定测试用例：{html.escape(test_id)}")

