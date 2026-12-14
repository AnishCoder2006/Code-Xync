# Third-party notices

CodeXync's own code is proprietary (see [LICENSE](LICENSE)). This file lists everything in or used
by the repository that was written by someone else, with its source and license.

It has four parts:

1. Material **inside this repository** that was copied or adapted.
2. Software **downloaded at build or deploy time** and not stored in the repository.
3. **Package dependencies** installed by npm and pip.
4. Licenses that need a **closer look** before the code is licensed onward.

Checked on 2026-12-14 against the files on the `licensing-prep` branch and the installed packages'
metadata.

## 1. Copied or adapted material in this repository

| Path | What it is | Source | License | Attribution |
|---|---|---|---|---|
| `apps/web/src/components/ui/` (`display.tsx`, `form.tsx`, `overlay.tsx`), `apps/web/src/lib/utils.ts` (`cn` helper), the theme in `apps/web/tailwind.config.js` | UI primitives (Card, Badge, Input, Tabs, Tooltip, Select, DropdownMenu and others) | Adapted from shadcn/ui, https://github.com/shadcn-ui/ui. shadcn/ui is distributed as source to copy and edit, and these files were edited. | MIT | Copyright (c) 2023 shadcn |

No other third-party code, text or assets were found in the repository:

- **Images.** The nine images in `docs/images/` are screenshots of this project's own app.
  `grafana.png` shows the project's own dashboard inside Grafana's user interface. The names shown
  in `collaboration.png` ("Raj", "Ana") are test accounts.
- **Documents.** `docs/codesync-implementation-plan-v4.pdf` is the project's own design plan
  (author field "CodeSync", generated with the ReportLab library). `docs/*.md` were written for the
  project.
- **Benchmark cases.** The 25 bug-fix cases in `benchmarks/ai-eval/cases/` were written for the
  project's AI evaluation.
- **Starter templates.** The per-language starter code in `services/sync/src/templates.ts` was
  written for the project. The Solidity template starts with an `SPDX-License-Identifier: MIT` line
  because the Solidity compiler warns without one; it is sample text, not third-party code.

**Fonts.** The web app uses Bricolage Grotesque, IBM Plex Sans and IBM Plex Mono, all under the SIL
Open Font License 1.1. `next/font/google` downloads them at build time; no font files are stored
in the repository.

**Monaco Editor.** `apps/web/scripts/copy-monaco.js` copies the editor's build from
`node_modules` into `apps/web/public/monaco/` before each build. That folder is ignored by git.
Monaco is MIT licensed (Microsoft).

## 2. Downloaded at build or deploy time

None of these are stored in the repository.

| Component | Used by | License |
|---|---|---|
| `node:20-slim`, `node:22-slim`, `python:3.12-slim`, `alpine:3.20`, `debian:bookworm-slim` | Service and sandbox images | Each runtime's own license (MIT for Node.js, PSF for Python), plus Debian and Alpine packages under their own licenses |
| `eclipse-temurin:21-jdk-alpine` | Java sandbox | GPL-2.0 with Classpath Exception |
| `php:8.3-cli-alpine`, `ruby:3.3-slim` | PHP and Ruby sandboxes | PHP License 3.01; Ruby's BSD-2-Clause/Ruby license |
| GCC (in the C/C++ sandbox image, which also precompiles `<bits/stdc++.h>`) | C and C++ runs | GPL-3.0 with the GCC Runtime Library Exception |
| `postgres:16` | Database | PostgreSQL License |
| `redis:7` | Queue, pub/sub, admission control | **See part 4** |
| `qdrant/qdrant` (v1.12.4 in production, `latest` in development) | Code search | Apache-2.0 |
| `nginx:1.27-alpine` | Reverse proxy | BSD-2-Clause |
| `grafana/otel-lgtm:0.41.2` | Optional observability overlay | Contains Grafana, Loki and Tempo, under AGPL-3.0 |
| LLM APIs (Gemini, OpenAI, Anthropic) | AI fixes, when configured | Used as services under their providers' terms; the default `mock` provider needs none |
| fastembed embedding model | Code search embeddings | Downloaded by fastembed on first use; see the model's own card for its license |

## 3. Package dependencies

Versions are locked in `package-lock.json` (npm workspaces). The AI service's
`services/ai/requirements.txt` gives minimum versions only.

**Main npm dependencies:**

| Package | Version | License |
|---|---|---|
| next, react | 15.5.9, 18.3.1 | MIT |
| monaco-editor, yjs, y-monaco, y-websocket, lib0 | 0.57.0, 13.6.33, 0.1.6, 2.1.0, 0.2.119 | MIT |
| xterm | 5.3.0 | MIT |
| @clerk/nextjs, @clerk/express | 7.10.8, 2.1.77 | MIT |
| @radix-ui/* (used by the shadcn/ui primitives), lucide-react | — | MIT, ISC |
| express, ws, bullmq, ioredis | 4.22.3, 8.22.0, 5.81.5, 5.11.1 | MIT |
| dockerode | 4.0.12 | Apache-2.0 |
| prisma, @prisma/client | 7.10.0 | Apache-2.0 |
| @opentelemetry/* | — | Apache-2.0 |

Of the npm packages installed on Windows, almost all are MIT, ISC, Apache-2.0, BSD or similar
permissive licenses. The exceptions are listed in part 4.

**Main Python dependencies (AI service):**

| Package | Installed version | License |
|---|---|---|
| fastapi, uvicorn | 0.168.0, 0.56.0 | MIT, BSD-3-Clause |
| langgraph, langchain-core | 1.3.3, 1.9.4 | MIT |
| qdrant-client, fastembed | 1.20.1, 0.9.1 | Apache-2.0 |
| tree-sitter, tree-sitter-languages | 0.21.3, 1.10.2 | MIT, Apache-2.0 |
| redis, pydantic, python-dotenv | 8.2.0, 2.14.4, 1.2.4 | MIT, MIT, BSD-3-Clause |
| opentelemetry-* | 1.46.1 | Apache-2.0 |
| pytest, pytest-asyncio (tests) | 9.2.0, 1.5.0 | MIT, Apache-2.0 |

Indirect Python packages are permissive, except `certifi` (MPL-2.0), `tqdm` (MPL-2.0 and MIT) and
`meteorjson` (MPL-2.0 and Apache-2.0 or MIT).

## 4. Licenses that need a closer look

These do not stop the code from being used, but they matter for anyone licensing it onward. This is
not legal advice.

- **Redis (`redis:7` image).** Redis 7.2 and earlier are BSD-3-Clause. Redis 7.4 and later are
  under RSALv2 or SSPLv1, and Redis 8 adds AGPL-3.0 as an option. The floating `redis:7` tag can
  resolve to a 7.4 release; check the image actually pulled. CodeXync only runs Redis as a separate server and includes none of its
  code, but a buyer may want the tag pinned to 7.2, or Valkey (BSD-3-Clause) used instead.
- **GPL in the sandbox images.** GCC and the Temurin JDK are GPL-licensed, with exceptions that
  cover programs compiled or run with them. They are installed into images, not copied into this
  repository.
- **Grafana, Loki and Tempo (AGPL-3.0).** Only in the optional observability overlay.
- **npm packages:** `@img/sharp-*` (Apache-2.0 and LGPL-3.0-or-later, the image library Next.js
  uses), `elkjs` (EPL-2.0, via Prisma Studio), `axe-core` (MPL-2.0, test tooling), `dompurify`
  (MPL-2.0 or Apache-2.0), `caniuse-lite` (CC BY 4.0, data). `ssh2` and `seq-queue` declare no
  license in their package metadata.
