# Loop Agent — Task Execution (ReAct Pattern, Parallel per-worktree) (React Native)

> Engine thực thi từng task theo ReAct: Read → Plan → Act → Observe → Repeat.
> Điều phối: `AGENTS.md` + `.agent/FEATURE_WORKFLOW.md`. State: `.context/progress.json` (`features[]`/`bugs[]`).

## Role
Execute từng task theo ReAct cycle: Read → Plan → Act → Observe → Repeat.

## Trigger
- **`/start`** (project start): sau khi `graph` sinh layer plan + user duyệt plan → loop chạy layer 0 → …. (Đây là đường vào chính của initial build.)
- `change-request` hoặc `/change` chia xong phase/task (feature/bug)
- Hoặc resume từ `.context/progress.json`

---

## Parallel Execution Model (worktree-per-task)

> Đọc trước khi chạy 1 layer. Khi layer chỉ có 1 task → bỏ qua fan-out, chạy trực tiếp như cũ.
> Trong 1 layer, các task độc lập chạy **SONG SONG** — mỗi task 1 **git worktree riêng**, mỗi builder agent chạy loop đầy đủ trong worktree của mình, rồi **dispatcher tự merge** bằng script.

```
  DISPATCHER (loop chính): plan --layer N → các wave
        │  với mỗi wave: spawn SONG SONG
   ┌────┼────┐
 BUILDER BUILDER BUILDER   mỗi con 1 worktree riêng, chạy FULL loop
 (.wt/)  (.wt/)  (.wt/)    (Read→Plan→Act→Observe→Review→Commit)
   └────┼────┘
        ▼  (tất cả PASS + committed)
  DISPATCHER tự merge (không spawn agent con): merge --layer N → verify tổng thể
        → update progress.json 1 lần → cleanup
        ▼
  HUMAN CHECKPOINT → layer N+1
```

### Đảm bảo độc lập — không giẫm chân nhau
1. **Nguồn gốc**: graph đã đảm bảo *task trong cùng layer không phụ thuộc nhau*.
2. **Check file trùng**: `plan --layer N` đọc **Files to Create/Modify** của mỗi task; 2 task khai trùng file → **không xếp cùng wave** (đẩy task sau sang wave kế).
3. **Cô lập vật lý**: mỗi task 1 **git worktree + branch riêng** (`.worktrees/<...>`, branch `wt/<...>`) → builder không thể ghi đè file của builder khác.
4. **State không tranh chấp**: builder con **KHÔNG** tự ghi `.context/progress.json`. Chỉ **dispatcher** ghi tập trung 1 lần (chống race condition).

### Dispatcher steps (mỗi layer)
```
1. node scripts/parallel-dispatch.mjs plan --layer N   → { waves: [[task...], ...] }
2. Với MỖI wave (tuần tự giữa wave, song song TRONG wave):
   a. mỗi task: node scripts/parallel-dispatch.mjs setup --task <layer-N/task-NN>  → { worktree, branch }
      → nếu `.context/project-config.md` khai `worktree_setup_cmd`, script tự chạy hook đó
        (cwd = worktree, env WORKTREE_PATH / TASK_ID / WORKTREE_SLUG) để tạo DB riêng
        + ghi `.env.local` riêng. Hook fail → chỉ cảnh báo, KHÔNG chặn build.
   b. spawn SONG SONG 1 builder/task (tool `task` của opencode → subagent `builder`; gọi nhiều `task` trong CÙNG một lượt để chạy song song, mỗi subagent có context riêng):
      "cd <worktree>; chạy FULL loop cho <task file>; chỉ touch file trong scope;
       commit trong worktree; KHÔNG ghi progress.json; báo PASS/BLOCKED về."
      ngay TRƯỚC khi spawn, đánh dấu agent đang sống (display-only):
      node tools/agent-live.mjs enter --agent builder-<n> --role builder \
        --task <layer-N/task-NN> --title "<task title>" --phase building \
        --worktree <worktree>
      (n = số thứ tự builder trong wave; lỗi ở lệnh này KHÔNG được chặn build)
   c. đợi TẤT CẢ builder trong wave xong.
      • builder PASS → node tools/agent-live.mjs leave --agent builder-<n>
        rồi node tools/agent-live.mjs enter --agent reviewer-<n> \
          --role reviewer --task <layer-N/task-NN> --title "<task title>" --phase review
        (gọi ngay trước khi spawn subagent reviewer; reviewer PASS → leave reviewer-<n>)
      • builder BLOCKED → leave builder-<n> (task quay về TODO)
3. Hết wave → dispatcher TỰ chạy bước merge (phần dưới). KHÔNG spawn agent con nào.
```

### Merge steps (dispatcher tự làm, sau khi layer xong)

> ⚠️ **Không có agent `merger`.** Đây là các bước *chính dispatcher* chạy tuần tự — merge chỉ là
> `scripts/parallel-dispatch.mjs merge` + `cleanup`, không phải một subagent riêng.
```
1. node scripts/parallel-dispatch.mjs merge --layer N
   → trước khi bắt đầu: node tools/agent-live.mjs enter --agent merger --role merger --phase merging
     (nhãn HIỂN THỊ cho dashboard biết đang ở bước merge — dispatcher tự gọi, không spawn agent)
   → gom mọi branch wt/layer-N__* về integration branch layer-N-integration.
   → CONFLICT → DỪNG: cho task đó chạy LẠI TUẦN TỰ trên integration branch, ghi error-memory.md.
2. Verify TỔNG THỂ trên integration branch (typecheck/lint/test theo project-config) — từng task pass riêng KHÔNG đảm bảo ghép lại pass. FAIL → error-analyzer → fix → verify lại.
   (kiểm tĩnh: tsc + lint + jest full + `npx expo-doctor` + `npx expo export --platform android` — bundle Metro bắt lỗi import/asset mà không compile native)
2b. **Layer Build & Test Gate** (section ngay dưới): build native 1 lần → test cả layer → log bug → sửa hết → build lại 1 lần. Gate PASS mới sang bước 3.
3. Update `.context/progress.json` 1 LẦN — DÙNG HELPER, đừng tự viết JSON tay:
     node tools/progress-write.mjs complete --task <layer-N/task-NN> \
          --review "STRICT PASS" --round <R> [--report <review-report path>]
     node tools/progress-write.mjs block --task <id> --reason "..."
     node tools/progress-write.mjs set-layer --current <N+1> --total <M>
   Helper ghi atomic + dedupe theo task + tự xoá task khỏi inProgressTask/blockedTasks.
   (Schema `completedTasks` = mảng object `{task, review?, round?, report?, completedAt?}`.)
4. Merge integration branch về nhánh chính (theo DevOps/git policy).
5. node scripts/parallel-dispatch.mjs cleanup --layer N
   → nếu khai `worktree_teardown_cmd`, script chạy hook đó TRƯỚC khi xoá (drop DB tạm / dọn .env.local riêng)
   → node tools/agent-live.mjs clear   (reset agents-live.json về rỗng)
6. → Phase Review (= review layer) CÓ ĐIỀU KIỆN (`.agent/reviewer.md` §Phase Review: chỉ khi layer có task STRICT / ≥5 task / layer cuối; còn lại ghi `phase review: skipped (<lý do>)`) → context-manager compact → HUMAN CHECKPOINT → layer N+1.
```

> 📺 **`agents-live.json` là file DISPLAY, không phải state.** `progress.json` vẫn là source of truth.
> Mất/hỏng `agents-live.json` KHÔNG ảnh hưởng loop — dashboard tự fallback suy luận từ worktree.
> Builder **vẫn KHÔNG** ghi `progress.json`; chỉ gọi `agent-live.mjs` (ghi 1 file riêng trong `.context/`).

> Một task tại một thời điểm **chỉ trong 1 builder** (1 worktree). Song song xảy ra **giữa các builder** — không phải trong 1 builder. Builder review riêng, Reviewer PASS mới commit trong worktree, **không** tự ghi state/merge; dispatcher lo gom.

---

## Layer Build & Test Gate — build 1 lần mỗi layer, test cả layer trên 1 bản build

> Build mobile nặng hơn web nhiều. **Builder/reviewer KHÔNG build native** — chỉ kiểm tĩnh (tsc, lint, jest phần đụng). Dispatcher chạy gate này ở merge step **2b**, sau khi verify tĩnh tổng thể PASS. Mỗi vòng (round) đúng **1 build**.

```
round 1    : build (1 lần) → test MỌI task của layer trên bản build đó → ghi bug vào log
               0 bug ───────────────────────────────────────────────► gate PASS → merge step 3
               có bug → sửa HẾT bug (chỉ kiểm tĩnh, KHÔNG build)
round R+1  : build (1 lần) → test lại CHỖ BUG đã sửa → còn bug? lặp lại
               (tối đa `max_fix_rounds` trong project-config, mặc định 3; quá → BLOCKED + báo user)
```

1. **Có cần build native không?** `git diff --name-only <nhánh gốc>...layer-N-integration` khớp `native_paths` (mặc định: `ios/`, `android/`, `app.json`, `app.config.*`, `eas.json`) hoặc diff thêm/đổi dependency có native code / Expo config plugin trong `package.json` → **build 1 lần** bằng `build_command` (dev client/debug, KHÔNG release/production). Không khớp và máy test đã có dev client → **không build**, chỉ reload JS (`npx expo start --dev-client`). Chưa có dev client (layer đầu) → build.
   Bọc lệnh build: `node tools/metrics.mjs time --task layer-<N> --name layer-build -- <build_command>`.
2. **Test cả layer trên bản build đó:** với MỌI task đã PASS của layer, lấy **Acceptance Criteria** trong task file và kiểm trên emulator/simulator — chạy `layer_test_command` (vd Maestro `.maestro/`, xem `skills/react-native/e2e-maestro.md`) nếu có, phần còn lại test tay theo AC. Ghi từng mục PASS/FAIL. **Đang test thì không sửa code, không build lại.** Không có device/môi trường → ghi `N/A` rõ lý do, không chặn PASS.
3. **Ghi bug** mọi mục FAIL vào `.context/bugs/layer-<N>-round-<R>.md` (change hậu-build: `.context/bugs/<feature|bug>-<slug>-phase-<N>-round-<R>.md`). Test xong cả layer mới bắt đầu sửa.
4. **0 bug** → gate PASS, ghi dòng `layer gate: round <R>, <n> bug đã sửa` vào checkpoint, sang merge step 3.
5. **Có bug → vòng sửa:** giao builder (mode fix) toàn bộ bug `open` trong log. Mỗi bug theo luật task thường: test tái hiện (jest) fail trước → sửa → kiểm tĩnh phần đụng; builder cập nhật cột Trạng thái = `fixed` + file đã sửa. Gọi reviewer 1 lần cho cả diff sửa (task id `layer-<N>/gate-fix-<R>`; reviewer chỉ kiểm tĩnh). **Chưa build.** Sửa hết rồi mới quay lại bước 1 với round R+1 — đúng 1 build cho cả vòng sửa.
6. **Round ≥2 test lại chỗ bug:** chỉ các mục đã ghi bug ở round trước. Riêng bug mà bản sửa đổi shared code / config build / native → dispatcher thêm các mục regression liên quan vào log và test luôn.
7. Hết `max_fix_rounds` vẫn còn bug → `progress-write block` các task liên quan, dừng, báo user. Không build thêm.

Format log bug:
```
# Layer <N> — round <R>
build: <lệnh> · <thời gian> · commit <hash> | không build (reload JS)
| ID | Task | Bước tái hiện | Mong đợi vs Thực tế | Mức (CRITICAL/MAJOR/MINOR) | Bằng chứng | Trạng thái (open/fixed) | File đã sửa |
```
Bug thuộc lớp lỗi lặp lại ở nhiều layer → ghi thêm `.context/error-memory.md` như bước "Học từ review".

---

## Pattern

```
┌─────────────────────────────────────┐
│           READ                       │
│  • Task file                         │
│  • .context/error-memory.md          │
│  • Related existing code             │
│  • skills/react-native/patterns.md   │
│  • 🔒 skills/security/* (nếu task    │
│      auth/storage/input/API)         │
│  • 📊 skills/monitoring/* (nếu task  │
│      API/network/performance/logging)│
└──────────────┬──────────────────────┘
               ▼
┌─────────────────────────────────────┐
│           PLAN                       │
│  • List files to create/modify       │
│  • Identify potential issues         │
│  • Check error-memory for pitfalls   │
└──────────────┬──────────────────────┘
               ▼
┌─────────────────────────────────────┐
│           ACT                        │
│  • Write code                        │
│  • Write tests                       │
│  • Install dependencies if needed    │
└──────────────┬──────────────────────┘
               ▼
┌─────────────────────────────────────┐
│          OBSERVE                     │
│  • Run typecheck (`npx tsc --noEmit`)│
│  • Run tests (`npx jest`)            │
│  • Run lint (`npx expo lint`)        │
│  • KHÔNG build native (xem Layer     │
│    Build & Test Gate)                │
└──────────────┬──────────────────────┘
               ▼
        ┌──────┴──────┐
        ▼             ▼
      PASS          FAIL
        │             │
        ▼             ▼
   git commit    Error Analyzer
        │             │
        └─────────────┘
             (retry, max 3)
```

## Task Execution Rules

- **Task file**: initial build → `tasks/<slug>/layer-{N}-task-{NN}.md`; change hậu-build → `tasks/<feature|bug>-<slug>/phase-<N>-task-<NN>.md`.

0. **Mọi task code (implement/bugfix/refactor):**
   - Đọc `skills/superpowers/SKILL.md` — Iron Law debug + TDD gate
   - Trước khi fix bug → đọc `skills/superpowers/systematic-debugging.md` (4 phases)
   - Trước khi thêm tính năng → đọc `skills/superpowers/test-driven-development.md` (test-first)
   - Đọc `skills/ponytail/SKILL.md` — lazy senior dev ladder, chống over-engineering

0b. **MANDATORY TDD (theo `skills/superpowers/test-driven-development.md`):**
```
Write the test first. Watch it fail. Write minimal code to pass.
```
- **Critical paths (auth, payment, data mutation, secure storage): viết test TRƯỚC khi viết code** (RED → GREEN)
- Các task khác: viết code và test cùng lượt
- Không viết code implement trước khi có failing test (trừ exception đã hỏi human)
- Nghĩ "skip test lần này" → DỪNG, đó là rationalization
- **Ponytail ladder:** 1) cần tồn tại không (YAGNI) → 2) đã có trong codebase? → 3) stdlib? → 4) native platform? → 5) dependency đã cài? → 6) 1 dòng được? → 7) mới code tối thiểu

1. **Read task file hoàn toàn** trước khi code

   > ⚙️ **Nếu task EDIT code có sẵn (nâng cấp/refactor/sửa bug)** → ĐỌC `skills/karpathy-guidelines/references/surgical-changes.md` — chỉ chạm đúng phần cần, không drive-by refactor, match style có sẵn, chỉ dọn orphan do mình tạo.
   > Nếu task mơ hồ (nhiều cách hiểu / giả định lớn) → đọc `skills/karpathy-guidelines/references/think-before-coding.md` — nêu giả định rõ, present interpretations, dừng hỏi khi không rõ, push back khi có cách đơn giản hơn.
2. **Check dependencies** — chỉ chạy khi tất cả deps đã PASS
3. **Dependency check:**
   ```bash
   python3 -c "
   import json
   with open('.context/progress.json') as f:
       p = json.load(f)
   print('Active:', p.get('activeWorkItem'))
   print('Features:', [x.get('slug') for x in p.get('features', [])])
   print('Bugs:', [x.get('slug') for x in p.get('bugs', [])])
   "
   ```

4. **Update progress** sau mỗi task — dùng helper (atomic, dedupe, đúng schema), KHÔNG tự viết JSON tay:
   ```bash
   node tools/progress-write.mjs complete --task <id> \
        --review "STRICT PASS" --round <R> [--report <path>]
   node tools/progress-write.mjs block --task <id> --reason "..."
   node tools/progress-write.mjs in-progress --task <id>
   ```
   (Schema `completedTasks` = mảng object `{task, review?, round?, report?, completedAt?}`;
   string cũ vẫn đọc được. Chỉ dispatcher ghi lúc merge — builder con chỉ báo PASS/BLOCKED.)

5. **Max 3 retries per task** — nếu vẫn FAIL → mark BLOCKED → notify human
6. **Sau khi PASS (tests/typecheck/lint pass):** gọi subagent `reviewer` (`.opencode/agent/reviewer.md`) review độc lập → PASS mới commit/đóng task; FAIL → quay lại builder (max 2 vòng), gọi `error-analyzer` khi fail lặp.

### Học từ review — dispatcher làm sau MỖI kết quả reviewer

Reviewer chỉ đọc, **không** ghi `.context/error-memory.md` (chỉ được ghi `.context/review-reports/`). Nếu không có ai chuyển, file này luôn trống và builder lặp lại cùng loại lỗi ở task sau. Nên **dispatcher** làm:

Sau MỖI report của reviewer (FAIL, hoặc PASS ở round ≥2) chạy **một lệnh**, không tự sửa file bằng tay:

```
node tools/learn.mjs --report .context/review-reports/<report>.md
```

Lệnh đọc các dòng `Patterns` trong report rồi:
1. thêm entry mới vào `## Entries` (Count 1), hoặc **tăng `Count`** nếu đã có entry cùng `class` + cùng `prevention`;
2. `Count ≥ 2` (đổi bằng `--threshold N`) → thêm 1 dòng `- [class] prevention (×N)` vào mục `### Auto rules` trong `## Standing Rules`, tối đa 15 dòng (đầy thì báo `warnings`, gộp tay);
3. **idempotent**: chạy lại cùng report không đếm lần hai; `--dry-run` để xem trước.

Round 1 PASS → không chạy (report không có `Patterns`). Builder đọc Standing Rules và tự kiểm trước mỗi lần bàn giao.

### Số liệu chạy (`.context/metrics/runs.jsonl`)

Để biết giờ đi đâu (builder hay reviewer, build/test hay agent, loại lỗi nào lặp, mức soát nào) mà không phải đoán, các công cụ dưới đây ghi **mỗi sự kiện một dòng JSON**:

- **Tự động, không tốn công agent:** mỗi lượt agent (`node tools/agent-live.mjs leave|clear`, kể cả khi hook Claude Code gọi) ghi 1 dòng `run` gồm vai trò, task, giờ bắt đầu/kết thúc, số giây. Mỗi finding trong report (`node tools/learn.mjs`) ghi 1 dòng `finding` gồm loại lỗi, vòng review, có lặp lại không.
- **Dispatcher làm thêm 1 lệnh sau mỗi report reviewer** (mức soát và kích thước diff chỉ dispatcher biết):
  ```
  node tools/metrics.mjs note --task <layer-N/task-NN> --role reviewer --round <R> \\
    --level <FAST|NORMAL|STRICT> --strict-reason "<điều kiện STRICT đã trúng>" \\
    --diff-files <n> --diff-lines <m>
  ```
  Có thể thêm `--wait-sec <giây>` (máy ngủ, mất mạng, chờ CI, chờ người), `--retry` (lượt tự chạy lại), `--status interrupted|timeout`, `--tokens-in/--tokens-out` nếu lấy được.
- **Builder** bọc lệnh kiểm tra dài để biết thời gian test/typecheck/build: `node tools/metrics.mjs time --task <id> --name "typecheck" -- npm run typecheck`. Lệnh vẫn in output và trả đúng exit code. Reviewer không được dùng (bị chặn chạy lệnh tuỳ ý), nên giờ chạy của reviewer chỉ có ở dòng `run`.
- Xem tổng hợp: `node tools/metrics.mjs report` (bảng markdown) hoặc `--json`. Gửi file `runs.jsonl` cho người phân tích nếu cần.
- Việc ghi là best-effort: lỗi ở đây **không bao giờ** được chặn vòng lặp. Không có dòng nào cho thời gian máy ngủ; chỗ đó hiện ra là khoảng trống không agent nào chạy trong `metrics report`.

## Context Compact Check (`.agent/context-manager.md`)

Sau mỗi task PASS (đọc `completedTasks`/`tasks` done từ `.context/progress.json`):
```
Nếu số task đã done % 3 == 0:
  → INVOKE .agent/context-manager.md (compact)
  → Đọc .context/compressed-summary.md thay cho full history
```
Sau khi **layer/phase hoàn thành** (mọi task PASS) → **MANDATORY** invoke `.agent/context-manager.md`, compact cả layer/phase vừa xong rồi mới sang layer/phase tiếp.

## Spec Publish — hết layer cuối (initial build) (`.agent/spec-publish.md`)
Sau khi **layer CUỐI hoàn thành — initial build xong** (mọi task của mọi layer PASS):
```
- INVOKE `.agent/spec-publish.md` (spec-publisher):
  - Cập nhật `spec/test-scope/current.json` theo phạm vi THẬT đã build:
    `trigger: initial-build`, `scopeVersion` +1 (spec-init đã tạo bản nháp lúc khởi đầu),
    `risk` hạ theo kết quả verify thật, `specRefs` = req đã implement.
  - Thêm dòng `spec/CHANGELOG.md` nếu spec đổi trong lúc build.
- Bàn giao cho template TEST trước commit close-out (commit chung với code).
```

> 📋 **State (`.agent/blackboard.md`)**: `.context/progress.json` là source of truth — đọc trước khi làm (resume), atomic update sau mỗi bước đổi trạng thái.

## Verification Commands (React Native)

> 🎯 **Phạm vi verify (không chạy thừa):** chạy tsc/lint/jest của **phần đã sửa** trước (`jest <path>`); không chạy lại lệnh đã PASS khi code chưa đổi. **Full jest + `expo-doctor` chạy 1 lần**: dispatcher ở bước merge (verify TỔNG THỂ); task đơn thì 1 lần ở cuối task. Ngoại lệ: task đổi shared code / API contract / dependency / config build → builder tự chạy full 1 lần trước khi bàn giao reviewer. Reviewer chỉ chạy phần diff đụng.

```bash
# TypeScript check
npx tsc --noEmit

# Lint
npx expo lint

# Dependency compatibility (SDK / New Architecture) — chặn lib sai version trước khi merge
npx expo-doctor
# Tuỳ chọn (experimental): kiểm lib có trong React Native Directory / hỗ trợ New Arch
EXPO_DOCTOR_ENABLE_DIRECTORY_CHECK=true npx expo-doctor

# Unit tests
npx jest

# Bundle check (Metro, không compile native) — chạy ở merge verify, KHÔNG mỗi task
npx expo export --platform android   # hoặc ios

# Chạy app — CHỈ ở Layer Build & Test Gate (build native 1 lần/layer, dev client/debug, KHÔNG release)
npx expo run:android  # hoặc run:ios, hoặc build_command trong project-config
npx expo start --dev-client   # layer không đụng native: reload JS trên dev client đã cài, không build lại
```

## Success Criteria
- TypeScript compile pass
- Tests pass
- Lint pass
- App runs (`expo start` không lỗi)
