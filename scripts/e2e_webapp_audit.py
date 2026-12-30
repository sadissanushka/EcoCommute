"""Playwright webapp-testing E2E audit for EcoCommute.

Checks the unified commuter/driver app (http://localhost:5173) at a 390x844
mobile viewport and the Admin Operations Overview (http://localhost:3005/admin)
at 1440x900 against the running Docker stack.

Usage:
    python scripts/e2e_webapp_audit.py

Optional env vars:
    COMMUTER_URL   (default: http://localhost:5173)
    DASHBOARD_URL  (default: http://localhost:3005)
    SHOTS_DIR      (default: disabled unless set)
    TEST_PASSWORD  (default: Password123!)
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import List, Tuple

from playwright.sync_api import Page, sync_playwright

COMMUTER_URL = os.environ.get("COMMUTER_URL", "http://localhost:5173").rstrip("/")
DASHBOARD_URL = os.environ.get("DASHBOARD_URL", "http://localhost:3005").rstrip("/")
TEST_PASSWORD = os.environ.get("TEST_PASSWORD", "Password123!")
SHOTS_DIR = os.environ.get("SHOTS_DIR", "").strip()


def save_shot(page: Page, name: str) -> None:
    if not SHOTS_DIR:
        return
    out = Path(SHOTS_DIR)
    out.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(out / f"{name}.png"), full_page=True)


def attach_monitors(page: Page, label: str, page_errors: List[str], server_errors: List[str]) -> None:
    page.on("pageerror", lambda err: page_errors.append(f"[{label}] {err}"))

    def on_response(res) -> None:
        if res.status >= 500:
            server_errors.append(f"[{label}] HTTP {res.status} {res.url}")

    page.on("response", on_response)


def check_no_horizontal_overflow(page: Page, label: str, overflow_issues: List[str]) -> None:
    metrics = page.evaluate(
        "() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth })"
    )
    if metrics["scrollWidth"] > metrics["clientWidth"] + 1:
        overflow_issues.append(
            f"[{label}] horizontal overflow: scrollWidth={metrics['scrollWidth']} > clientWidth={metrics['clientWidth']}"
        )


def login_commuter(page: Page, email: str, password: str) -> None:
    page.goto(f"{COMMUTER_URL}/#/login", wait_until="networkidle")
    page.wait_for_selector("#email", timeout=15000)
    page.fill("#email", email)
    page.fill("#password", password)
    page.click('button[type="submit"]')
    page.wait_for_function("() => !window.location.hash.startsWith('#/login')", timeout=15000)
    page.wait_for_load_state("networkidle")


def run_audit() -> int:
    page_errors: List[str] = []
    server_errors: List[str] = []
    overflow_issues: List[str] = []
    checks: List[Tuple[str, bool, str]] = []

    with sync_playwright() as p:
        launch_kwargs = {"headless": True}
        channel = os.environ.get("PW_CHANNEL", "chrome").strip()
        if channel:
            launch_kwargs["channel"] = channel
        browser = p.chromium.launch(**launch_kwargs)

        try:
            # 1. Commuter flow (mobile viewport 390x844)
            ctx_rider = browser.new_context(viewport={"width": 390, "height": 844})
            page = ctx_rider.new_page()
            attach_monitors(page, "rider", page_errors, server_errors)

            page.goto(f"{COMMUTER_URL}/#/login", wait_until="networkidle")
            save_shot(page, "01_commuter_login")
            check_no_horizontal_overflow(page, "rider:login", overflow_issues)

            login_commuter(page, "emp1@syscolabs.com", TEST_PASSWORD)
            page.wait_for_timeout(1200)
            save_shot(page, "02_commuter_home")
            home_text = page.inner_text("body")
            home_ok = ("Hello," in home_text) and ("Book shuttle" in home_text) and ("Commute pass" in home_text)
            checks.append(("Rider Home renders live content", home_ok, f"hash={page.url}"))
            check_no_horizontal_overflow(page, "rider:home", overflow_issues)

            for view, shot_name, marker in [
                ("booking", "03_commuter_booking", "Book"),
                ("bookings", "04_commuter_my_bookings", "Booking"),
                ("pass", "05_commuter_pass", "Pass"),
                ("wallet", "06_commuter_wallet", "LKR"),
                ("tracking", "07_commuter_tracking", ""),
            ]:
                page.goto(f"{COMMUTER_URL}/#/{view}", wait_until="networkidle")
                page.wait_for_timeout(800)
                save_shot(page, shot_name)
                check_no_horizontal_overflow(page, f"rider:{view}", overflow_issues)
                body = page.inner_text("body")
                ok = bool(body.strip()) and (marker.lower() in body.lower() if marker else True)
                checks.append((f"Rider view #/{view}", ok, f"len={len(body)}"))

            ctx_rider.close()

            # 2. Driver flow (mobile viewport 390x844)
            ctx_driver = browser.new_context(viewport={"width": 390, "height": 844})
            dpage = ctx_driver.new_page()
            attach_monitors(dpage, "driver", page_errors, server_errors)

            login_commuter(dpage, "driver1@syscolabs.com", TEST_PASSWORD)
            dpage.wait_for_timeout(1000)
            dpage.goto(f"{COMMUTER_URL}/#/driver", wait_until="networkidle")
            dpage.wait_for_timeout(1000)
            save_shot(dpage, "08_driver_dashboard")
            check_no_horizontal_overflow(dpage, "driver:dashboard", overflow_issues)
            dbody = dpage.inner_text("body")
            checks.append(
                (
                    "Driver Dashboard renders",
                    "Driver" in dbody and len(dbody.strip()) > 20,
                    f"hash={dpage.url}",
                )
            )
            ctx_driver.close()

            # 3. Admin Dashboard (desktop viewport 1440x900)
            ctx_admin = browser.new_context(viewport={"width": 1440, "height": 900})
            apage = ctx_admin.new_page()
            attach_monitors(apage, "admin", page_errors, server_errors)

            apage.goto(f"{DASHBOARD_URL}/admin", wait_until="networkidle")
            apage.wait_for_timeout(800)
            # Fill sign-in gate if present
            email_input = apage.locator('input[type="email"]')
            if email_input.count() > 0 and email_input.first.is_visible():
                email_input.first.fill("admin@syscolabs.com")
                apage.locator('input[type="password"]').first.fill(TEST_PASSWORD)
                apage.locator('button[type="submit"]').first.click()
                apage.wait_for_load_state("networkidle")
                apage.wait_for_timeout(1500)

            save_shot(apage, "09_admin_overview")
            abody = apage.inner_text("body")
            admin_ok = "Operations Overview" in abody and "Riders (selected period)" in abody
            checks.append(("Admin Operations Overview renders", admin_ok, f"url={apage.url}"))
            ctx_admin.close()
        finally:
            browser.close()

    print("\n=== EcoCommute Playwright WebApp Audit ===")
    failed = False
    for name, ok, detail in checks:
        status = "PASS" if ok else "FAIL"
        if not ok:
            failed = True
        print(f"  [{status}] {name} ({detail})")

    print(f"  Page errors: {len(page_errors)}")
    for e in page_errors:
        print(f"    - {e}")
    print(f"  HTTP 5xx responses: {len(server_errors)}")
    for e in server_errors:
        print(f"    - {e}")
    print(f"  Mobile horizontal overflow issues: {len(overflow_issues)}")
    for e in overflow_issues:
        print(f"    - {e}")

    if failed or page_errors or server_errors or overflow_issues:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(run_audit())
