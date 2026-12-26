# Third-Party Notices

DeckTerm includes concepts and normalization logic derived from third-party
open-source projects. This file records the required attribution for that
derived work; it does not cover DeckTerm's own runtime dependencies (see
`package.json`).

## traycerai/traycer

The tool-input summary normalization (`toSummaryLine` in
`backend/telemetry.ts`) and the default-suppress nesting policy concept used
in DeckTerm's shell-integration telemetry are derived from
[traycerai/traycer](https://github.com/traycerai/traycer), licensed under the
Apache License, Version 2.0.

```
Copyright Traycer AI (traycerai/traycer contributors)

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

## herdrdev/herdr

The agent screen-rule data in `backend/agent-rules/claude.toml` and
`backend/agent-rules/codex.toml` is derived from
[herdrdev/herdr](https://github.com/herdrdev/herdr)
`src/detect/manifests/claude.toml` and `src/detect/manifests/codex.toml` at
commit `2ecf19a92fc3a7fff75b6ce3655ef04f4625ec01` (v0.9.5), modified by
DeckTerm (each file's header lists the edits). The region and matcher
semantics in `backend/agent-screen-rules.ts` are ported from
`src/detect/manifest.rs`, and the hysteresis constants in
`backend/agent-status.ts` from `src/pane/agent_detection.rs`, at the same
commit. herdr is licensed under the Apache License, Version 2.0. herdr ships
no NOTICE file and its copyright line is the unfilled template, so the holder
is recorded as "herdr contributors".

```
Copyright herdr contributors

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
```

## panva/oauth4webapi

The OpenID Connect client for company sign-in (`backend/services/oidc-client.ts`)
is built on [panva/oauth4webapi](https://github.com/panva/oauth4webapi)
version 3.8.9, used unmodified as a runtime dependency (pinned exactly in
`package.json`; it has no dependencies of its own). It is listed here, although
it is a dependency rather than derived work, because it carries the sign-in
protocol code. oauth4webapi is licensed under the MIT License.

```
The MIT License (MIT)

Copyright (c) 2022 Filip Skokan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## leeoniya/uPlot

The charts of the Monitor (`web/host-chart.js`) are drawn by
[leeoniya/uPlot](https://github.com/leeoniya/uPlot) version 1.6.32. Its minified
script and stylesheet are shipped unmodified in `web/assets/`
(`uplot-1.6.32.iife.min.js` and `uplot-1.6.32.min.css`), copied there from the
npm package by `scripts/build-assets.ts`. uPlot is licensed under the MIT
License.

```
The MIT License (MIT)

Copyright (c) 2022 Leon Sorokin

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
