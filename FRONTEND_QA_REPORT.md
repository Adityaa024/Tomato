# Tomato Live — Live Multi-Viewport Frontend QA Report (Phase 11)

**Target:** `https://tomato-live.centralindia.cloudapp.azure.com` (`99c8548`, bundle `index-lkDVCezf.js`)  
**Raw Evidence:** `reports/p11-browser-qa.json`  
**Automated Checks:** **`9/9 PASSED`** (`0` console errors, `0` page errors, `0` unexpected HTTP `>= 400` responses)

## Viewport & Overflow Matrix

| Role / Screen | Viewports Tested | Max Horizontal Overflow | Result |
| --- | --- | ---: | --- |
| Login / Auth (`Sign In`, `Create Account`, `Start Demo`) | `1440×900` | `0 px` | **PASS** |
| Customer Dashboard & Track Order | `320×568`, `360×640`, `390×844`, `768×1024`, `1024×768`, `1440×900`, `1920×1080` | `<= 2 px` (all 7 passed) | **PASS** |
| Customer Light & Dark Mode | `390×844` (light), `1440×900` (dark) | `0 px` | **PASS** |
| Restaurant Dashboard (incoming paid order) | `1440×900` | `0 px` | **PASS** |
| Rider Mobile Workspace | `320×568`, `390×844` | `0 px` | **PASS** |
| Admin Overview, Live Map & Incidents | `1440×900`, `1920×1080` | `-6 px` | **PASS** |

## Visual Inspection Findings (Honest Disclosure)

- **Clean Production Quality:** Login, Customer mobile light & desktop dark, Restaurant desktop, and Admin Incidents/Detail Drawer (`Phase 10`) rendered crisply with clean typography, high contrast, readable controls, and working MapLibre maps.
- **Minor Logged Polish Items:**
  - `BUG-026` (P2): Mobile Rider header (`390×844`) shows two notification bell icons (one from `AppShell` and a duplicate action bell in `RiderApp`).
  - `BUG-028` (P2): Admin Overview `Online Partners` reports total DB count (`102/1849`) while the `Fleet availability` bar reflects the latest `250`-rider fetch cap without repeating the `"Showing 250 of N"` note visible in the `Riders` tab.
  - Cosmetic note: On `1440×900` Live Map under software SwiftShader WebGL, vector basemap tiles were still streaming at `+1.8s` while markers, legend, and heatmap controls rendered cleanly.
