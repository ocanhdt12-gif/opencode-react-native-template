# React Native + Expo — Tech Stack

## Core

| Category | Technology | Version |
|----------|-----------|---------|
| Language | TypeScript | 5.x (Strict TS API default từ SDK 58) |
| Framework | React Native (via Expo) | SDK 58 (58.1.0 → RN 0.88.1, React 19.3.0) |
| Runtime | Expo Go / Dev Client | Latest |
| Bundler | Metro | Built-in (Rust transformer — bundle ~2x nhanh) |
| Navigation | React Navigation | v7 / Expo Router native tabs (stable) |

## Expo Core Packages

| Package | Use When |
|---------|----------|
| `expo-router` | File-based routing (recommended for new apps) |
| `@react-navigation/native` | Classic navigation (stack, tabs, drawer) |
| `expo-notifications` | Push notifications |
| `expo-secure-store` | Secure storage (tokens, sensitive data) |
| `expo-sqlite` | Local SQL database |
| `expo-location` | Geolocation |
| `expo-camera` | Camera access |
| `expo-image-picker` | Pick images from library |
| `expo-file-system` | File read/write |
| `expo-constants` | App config constants |
| `expo-device` | Device info |

## State Management

| Category | Library | Notes |
|----------|---------|-------|
| Global State | Zustand | Simple, no boilerplate |
| Server State | TanStack Query | Cache, refetch, mutations |
| Forms | React Hook Form + Zod | Validation |
| Local Storage | AsyncStorage / MMKV | Simple key-value |
| Complex Storage | SQLite (expo-sqlite) | Relational, offline |

## UI & Styling

| Category | Library | Notes |
|----------|---------|-------|
| Styling | StyleSheet / NativeWind | Native or Tailwind. Tuỳ chọn: **Unistyles 3** (opt-in, chỉ dev build — xem "Optional — Unistyles 3") |
| NativeWind | Tailwind for RN | Utility-first |
| UI Components | Tamagui / gluestack | Cross-platform component libs |
| Icons | @expo/vector-icons | Built-in icon set |
| Animations | react-native-reanimated | High-perf animations |
| Gestures | react-native-gesture-handler | Gesture handling |

## Networking

| Category | Library | Notes |
|----------|---------|-------|
| HTTP Client | axios / ky | Interceptors, error handling |
| Real-time | Socket.IO / react-native-sse | WebSocket / SSE |
| GraphQL | Apollo Client | If using GraphQL |
| Local Mock | MSW (mock service worker) | Dev/testing |

## Testing

| Category | Tool |
|----------|------|
| Unit Test | Jest + React Native Testing Library |
| Component | @testing-library/react-native |
| E2E | Maestro (recommended — xem `e2e-maestro.md`) / Detox |
| Coverage | jest coverage |

## Dev & Build

| Category | Tool |
|----------|------|
| Package Manager | npm / pnpm / yarn |
| Linting | ESLint (expo lint) |
| Formatting | Prettier |
| Git Hooks | **Lefthook** (xem "Git hooks — Lefthook") |
| Type Check | tsc --noEmit |
| Build | EAS Build (expo.dev) |
| Submit | EAS Submit |

## Version Pinning

Always pin exact versions in `package.json`:
```json
"dependencies": {
  "expo": "58.1.0",         // ✅ exact — Expo SDK 58 stable
  "react": "19.3.0",       // ✅ exact — theo Expo SDK 58
  "react-native": "0.88.1", // ✅ exact — theo Expo SDK 58
  "expo-router": "58.0.33"  // ✅ exact — core rewrite: data loaders/SSR/native tabs stable
}
```

⚠️ **Dùng `npx expo install` cho native modules** — tự chọn đúng version tương thích SDK. Không tự cài version bừa.

## Git hooks — Lefthook

Lefthook 2.3.1: 1 file `lefthook.yml`, job chạy **song song**, chỉ đụng file staged. Template RN chưa có git hook nào trước đây.

```bash
npm install -D lefthook@2.3.1     # + trong package.json: "scripts": { "prepare": "lefthook install" }
npx lefthook install
```

```yaml
# lefthook.yml
pre-commit:
  parallel: true
  jobs:
    - name: eslint        # Expo dùng ESLint (eslint-config-expo); `npx expo lint` cũng là ESLint
      glob: "*.{js,jsx,ts,tsx}"
      run: npx eslint {staged_files}
    - name: prettier
      glob: "*.{js,jsx,ts,tsx,json,md}"
      run: npx prettier --write {staged_files}
      stage_fixed: true   # tự `git add` lại file vừa format
pre-push:
  jobs:
    - name: typecheck
      run: npx tsc --noEmit
```

- **Cơ chế hook đã chạy thử** trên repo mẫu (lefthook 2.3.1 + oxlint + prettier): format + stage lại file đúng, lint lỗi chặn commit,
  job bỏ qua khi không có file khớp glob, `LEFTHOOK=0` bỏ qua hook. **Chưa chạy thử với một app Expo thật** (cần cài ESLint config của app).
- Repo đã bật Oxlint (skill `anti-slop`)? Thêm job `npx oxlint --deny-warnings {staged_files}` — thiếu `--deny-warnings` thì warning không chặn commit.
- Typecheck để ở `pre-push`, không đặt ở `pre-commit` (chậm). Hook chỉ là lớp nhanh cục bộ, CI vẫn là gate chính.

## Optional — Unistyles 3 (thay `StyleSheet`)

> ⚠️ **OPT-IN, không phải mặc định.** Chỉ dùng khi project cần theme / breakpoint / variants chạy native. Đọc hết "Đánh đổi" trước khi bật.

`react-native-unistyles` **3.9.0** (MIT) thay `StyleSheet` của RN bằng `StyleSheet` có theme, media query, variants, dynamic functions,
đổi theme/breakpoint không cần re-render ở JS (chạy trên Nitro / C++).

- **Yêu cầu** (theo tài liệu chính thức): RN ≥ 0.85, React ≥ 19, New Architecture, **Expo SDK ≥ 56**, Xcode ≥ 16.4.
  SDK 58 + RN 0.88 của template đủ điều kiện. Cài cùng `react-native-nitro-modules` (bản ≥ 0.37.1 cho Unistyles ≥ 3.4).
- **Cài**: `npx expo install react-native-unistyles react-native-nitro-modules`, bọc Metro config bằng `withUnistylesConfig`
  (`const { withUnistylesConfig } = require('react-native-unistyles/metro')`; chưa có file thì `npx expo customize metro.config.js`),
  rồi `npx expo prebuild --clean`. `react-native-reanimated` và `react-native-edge-to-edge` là peer **tuỳ chọn**.
- Dùng: đổi `import { StyleSheet } from 'react-native'` thành `from 'react-native-unistyles'`, phần còn lại của `StyleSheet.create` giữ nguyên.

**Đánh đổi (quan trọng):**
- ❌ **Expo Go KHÔNG chạy được** — chỉ **development build**. Luồng mặc định của template (`npx expo start # Expo Go` trong `loop.md`,
  `eas-preview.md`) phải đổi sang `npx expo run:ios|android` hoặc dev client khi bật Unistyles. Phải `prebuild` lại khi đổi native dependency.
- Là hệ styling thứ hai cạnh `StyleSheet` / NativeWind: **chọn một hướng styling chính** cho project, đừng để 2 hệ chồng lên nhau trên cùng component
  (tài liệu Unistyles không nói về NativeWind — đây là khuyến nghị, chưa kiểm).
- Đây là dependency native (Nitro) → thêm bước build native vào CI; Maestro E2E phải chạy trên dev build, không phải Expo Go.
- **Chưa chạy thử** trên app Expo SDK 58 thật ở máy này — số liệu ở trên lấy từ tài liệu chính thức (unistyl.es) và `npm view`.

## SDK 58 — điểm cần lưu ý (stable 07/10/2026)
- **New Architecture only** (bắt buộc từ SDK 55+): Old Architecture đã bị gỡ hẳn, flag `newArchEnabled` không còn tác dụng (luôn bật New Arch). Reanimated v4 + FlashList v4 **chỉ chạy New Arch**; iOS build precompiled (nhanh hẳn). Guideline: template **chỉ hỗ trợ New Arch** — bỏ mọi nhánh fallback Old Arch, đừng viết code điều kiện theo `newArchEnabled`.
- **Strict TS API default**: type-check chặt hơn, sửa lỗi type ẩn trước khi nâng.
- **Expo Router core rewrite**: data loaders, SSR, native tabs stable — ưu tiên native tabs thay custom tab bar.
- **iOS 27 App Intents + Android widgets** native support.
- **Metro Rust transformer** (bundle ~2x nhanh); AGP 9.
- **EAS CLI** (hiện 27.x; từ v24 đã đổi scheme một số lệnh) — cập nhật lại `.devops/templates/*` khi build thực tế.
- ⚠️ Luôn `npx expo install` để chọn version native modules khớp SDK 58.

## RN 0.88 — điểm cần lưu ý (đi kèm SDK 58)

### Variable fonts — `fontVariationSettings`
- `<Text>` hỗ trợ **object syntax** cho `fontVariationSettings` (rõ hơn chuỗi thô), chạy **cả iOS và Android**.
- Android hỗ trợ thêm trên **`TextInput`**.
- Dùng khi cần chỉnh weight/width/optical size của variable font mà không nhân bản font file:
  `fontVariationSettings: { wght: 550, wdth: 90 }`.
- Kiểm tra font thật có axis đó (`wght`, `wdth`, `opsz`) trước khi set — sai axis = không có hiệu ứng, không báo lỗi.

### iOS — `SceneDelegate` lifecycle
- RN 0.88 **thêm hỗ trợ SceneDelegate lifecycle** (trước đây app dùng AppDelegate lifecycle).
- App iOS mới/template mới nên đi scene-based; app cũ chuyển dần khi nâng iOS target.
- ⚠️ Khi migrate: mọi logic đọc `UIApplicationDelegate` window phải chuyển sang scene, không thì màn hình/app lifecycle không chạy.

### Event dispatch — web-based path mặc định
- RN 0.88 **bật mặc định** refactor event dispatch theo đường **web-based** (khớp cách web dispatch event).
- Hệ quả thực tế: code cũ dựa vào thứ tự/thời điểm dispatch kiểu legacy có thể thấy event đến khác đi → test lại flow có gesture/scroll/bubbling.
- `EventTarget` imperative API (`addEventListener` / `removeEventListener` / `dispatchEvent`) chạy trên native view ref ở kênh canary.

### DevTools
- Panel **Network** có trong DevTools; **inspection WebSocket** mới ở kênh **CANARY** (chưa phải mặc định).
- `Page.captureScreenshot` — chụp màn hình app từ DevTools, ở kênh **EXPERIMENTAL**; hữu ích cho agent tự verify UI.
- Không có DevTools fallback qua Microsoft Edge nữa: mở cửa sổ trình duyệt mặc định.

### Rozenite — plugin cho React Native DevTools (tuỳ chọn)

`rozenite` **2.8.0** (MIT): khung plugin cho DevTools của RN (panel mạng / storage / state… nằm ngay trong DevTools). Mặc định **TẮT**, chỉ bật khi
`WITH_ROZENITE=true`, nên không lọt vào production.

- **Cài**: `npx rozenite@latest init` (tự nhận bundler, cài `@rozenite/metro` và sửa `metro.config.js`), hoặc thủ công `npm install -D @rozenite/metro`
  rồi bọc config: `module.exports = withRozenite(config, { enabled: process.env.WITH_ROZENITE === 'true' })`. Chạy: `WITH_ROZENITE=true npx expo start`.
- **Cho agent**: CLI `rozenite agent` cho agent kiểm tra app đang chạy, liệt kê domain và gọi tool; `rozenite agent tap` stream message của plugin ra terminal.
  Hợp với mục tiêu để agent tự verify UI, bổ sung cho `Page.captureScreenshot` ở trên.
- ⚠️ Cả Unistyles và Rozenite đều bọc `metro.config.js`; nếu dùng cả hai, lồng cái này quanh cái kia và kiểm bằng `npx expo start` (chưa thử thứ tự).
- Hướng dẫn chính thức dùng `@react-native/metro-config`; app Expo dùng `expo/metro-config` như các hướng dẫn Expo khác. **Chưa chạy thử** trên app Expo thật
  (cần thiết bị/emulator + dev build). Ưu tiên thấp, chỉ là tiện ích DX.

