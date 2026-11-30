# Архитектура

```
FL64.exe (WebView2) ── инжект ui.js + fl-bridge.js ──► штатный script_handler
      ▲                                                    │
      │ CDP 127.0.0.1:<port>                               │ JSON-RPC tools/call
      │                                                    ▼
flai-agent (127.0.0.1)  ── очередь 1 вызов ──►  FLEngine MCP-диспетчер (48 инструментов)
   │  ▲ SSE / HTTP + X-FLAI-Token              └─ domain tools: snapshot/scaffold/mix/render/undo
   ▼  │
injected UI (Shadow DOM)                 LLM provider (base URL из настроек, стриминг)
```

- `flai-launcher` поднимает FL с CDP-портом, агент, держит панель, применяет runtime-патчи.
- `flai-agent` — единственный владелец CDP; очередь single-flight, таймаут 35 с, сброс моста.
- `flai-cdp` переинжектит скрипт на навигации и переподключается после закрытия панели.
- Все записи — через журнал с before/after; undo реверсит компенсирующими вызовами.
- Патчи: JSON-манифесты с nibble-масками, SHA-256 + FileVersion, runtime через WriteProcessMemory.
