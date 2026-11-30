---
name: vocal-chain
description: Подключение и настройка цепи обработки вокала в микшере FL Studio
---

# Вокальная цепь в FL Studio

## Типовая цепь на вокальном канале
1. Найди вокальный канал или свободную микшерную дорожку (например Insert 10, переименуй через `rename_mixer_tracks` в `Vocals`).
2. Подключи плагины по порядку через `effect_add` (или кастомные аналоги из базы VST — FabFilter, Valhalla, Waves, UAD, если установлены):
   - Слот 1: `Fruity Parametric EQ 2` (или `FabFilter Pro-Q 3`) — срез низа HPF 90–110 Гц, лёгкий вырез мути 250–350 Гц.
   - Слот 2: `Fruity Compressor` (или `CLA-2A` / `Pro-C 2`) — контроль динамики.
   - Слот 3: `Maximus` или `Fruity Limiter` — де-эссинг / пик-лимитирование.
   - Слот 4: `Fruity Reeverb 2` (или `ValhallaVintageVerb`) — короткий room/plate с `Wet` ~15–22%.
   - Слот 5: `Fruity Delay 3` — 1/4 или 1/8 ping-pong с фильтром верха и низким `Wet` (~10–15%).
3. После подключения каждого эффекта вызови `plugin_inspect`, чтобы при необходимости подкрутить `Wet`/`Threshold`/`Ratio`.
