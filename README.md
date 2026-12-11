# IG 爆紅店家 Google 地圖 · Mate Muse API 串接平台

專為整理 Instagram 爆紅店家並搭配 **Mate 的 Muse** 自動收錄所打造的雙欄式 Google 地圖網頁與零依賴 REST API 伺服器。

## 核心功能

- **左半邊：100% 官方 Google 地圖**
  - **免金鑰立即使用**：開頁即直接顯示官方 Google 地圖，點擊上方標記快速列或右側任一店家卡片即刻切換至該店家的 Google 地圖紅標位置。
  - **多點同時插針（Google Maps JavaScript API）**：點擊右上角「**Google Maps API Key**」貼入金鑰（或設定環境變數 `GOOGLE_MAPS_API_KEY` / 網址參數 `?gmaps_key=...`），即刻升級為原生 Google Maps JS 多點同時插針、自訂評分圖釘、`InfoWindow` 氣泡與 Google Geocoder 地址自動定位。
- **右半邊：IG 爆紅店家資訊整理**
  - 完整呈現 **貼文來源**（帳號、讚數、原貼文連結）、**地址**（一鍵複製、Google 地圖定位、Google 導航）、**Google 評分與評論數**、**店家介紹** 與熱門標籤。
  - 支援關鍵字搜尋、分類篩選與評分／評論數排序。
- **Mate Muse API 串接**
  - 後端 REST Webhook：`POST /api/muse/webhook`、`GET/POST /api/stores`、`PATCH/DELETE /api/stores/:id`、`GET /api/openapi.json` 及 SSE 即時推送 (`GET /api/events`)。
  - 前端 JS API：`window.MuseAPI.addStore(...)`、`window.postMessage`、`?muse_data=` 網址匯入。

## 快速啟動

```bash
node server.js
```

選用環境變數：
- `PORT`（預設 `3000`）
- `GOOGLE_MAPS_API_KEY`（填入後自動啟用原生 Google Maps JS 多點插針與 Google Geocoding）
- `MUSE_API_KEY`（選填，啟用 API Bearer / `X-API-Key` 驗證）
