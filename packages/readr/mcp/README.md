# READr CMS MCP

MCP endpoint: `https://<CMS hostname>/mcp`，使用與 CMS 相同的 Google Workspace OAuth client、callback 與 User list。這份實作放在 READr package 內，不需要重新發布已移除的 `lilith-mcp` npm 套件。

## 登入與權限

1. MCP client 讀取 protected-resource metadata 與 authorization-server metadata。
2. client 使用 S256 PKCE，導向 `/oauth/mcp/authorize`。
3. 直接沿用共用 `withGoogleAuth`、Google domain allowlist 與 CMS User email 比對，不自動新增使用者。共用套件在 Google 驗證成功後，將 `authenticationMethod: 'google'` 寫入受 Keystone 簽章保護的 session。MCP 授權頁只接受此類 session，並查詢目前 User 權限；密碼登入或沒有來源標記的舊 session 會導向 `/auth/google`，驗證後回到授權頁。同一帳號即使 `isPasswordLoginAllowed=true`，用 Google 登入仍可授權 MCP，用密碼登入則只能使用 CMS。
4. 頁面顯示用戶端名稱、完整 callback URL 與 scopes，使用者按「允許」後才簽發一次性 authorization code。拒絕不會建立 token。
5. client 以 code、PKCE verifier、client_id、redirect_uri 與 resource 換取 MCP access/refresh tokens。**Google token 與 CMS session cookie 不會交給 MCP client。**
6. 每次 MCP request 都重新查詢目前 User role、McpClient 狀態、scope 及 grant 是否有效，再以使用者身分呼叫 `context.query`。文章、圖片及 taxonomy 的存取控制、hook 與上傳儲存路徑均沿用 CMS。

目前允許 CMS 的 `admin`、`moderator`、`editor` 授權 MCP。分類與標籤新增／修改仍受原本 admin/moderator ACL 限制。User list 目前沒有停用旗標；刪除使用者或移除其允許的 role 會在下次 request 阻擋存取。

Access token 有效 **15 分鐘**；refresh token 每次使用後輪替，整個授權最長 **30 天**。refresh 重複使用會撤銷整個 grant，包含同時被其他執行個體簽發的 tokens。code/refresh 的一次性消耗使用資料庫條件更新，適用多 Cloud Run instances。敏感 token、code 與 consent ticket 只儲存 SHA-256 hash。MCP endpoint 僅接受 MCP Bearer token，不接受 CMS cookie 或 Google access token。

## 部署

先套用 migration `20261204000000_add_google_mcp`，再啟用功能。migration 只新增 `McpClient` 與 `McpRecord`；既有使用者與文章資料不變。

READr 依賴既有 `@mirrormedia/lilith-google-auth@0.3.0`。部署單一 package 的 Cloud Build 會從 npm 安裝，須先建置並發布這個共用套件版本，再部署 READr；不新增套件或專用 wrapper。

舊 CMS session 仍可使用 CMS，但沒有新來源標記時必須重新 Google 登入才能授權 MCP；不需要為此強制輪替 `SESSION_SECRET`。舊 MCP code/access/refresh/grant 沒有 Google 驗證標記時會被拒絕，既有 MCP 連線需重新授權。`isPasswordLoginAllowed` 與首次帳號初始化維持原有 CMS 行為。

| 變數 | 設定 |
| --- | --- |
| `IS_MCP_ENABLED` | `true` 才開啟，預設關閉 |
| `ACCESS_CONTROL_STRATEGY` | 必須為 `cms`；`gql` 和 `preview` 均不掛載 MCP/OAuth routes |
| `MCP_ISSUER` | CMS 公開 HTTPS origin，例如 `https://cms.example.org`，必須與 Google callback origin 相同 |
| `MCP_DYNAMIC_REGISTRATION_ENABLED` | 預設 `false`；需要 client 動態註冊時設為 `true` |
| `MCP_ALLOWED_ORIGINS` | 選用，逗號分隔的額外 browser origins；沒有 Origin 的 server-to-server 請求可用。預設只允許 CMS origin |
| `SESSION_SECRET` | 沿用 CMS secret，必須明確設定且去除前後空白後至少 32 字元；Google OAuth 啟用時即禁止預設開發 secret，不依賴 MCP 開關 |
| `GOOGLE_AUTH_PASSWORD_LOGIN_ENABLED` | 沿用 CMS 設定；`false` 時仍允許 `isPasswordLoginAllowed=true` 的帳號使用密碼登入 CMS，但密碼 session 不可授權 MCP |
| `GOOGLE_AUTH_*` | 沿用 CMS 的 client ID/secret、callback、allowed domains，不需另建 Google client |

`MCP_ISSUER` 不接受子路徑、query 或 fragment。正式環境必須 HTTPS；本機開發允許 HTTP localhost。callback `/auth/google/callback` 維持現有設定；MCP clients 的 redirect URIs 登記在 McpClient，不是 Google Console。

MCP HTTP transport 支援 `2025-11-25`、`2025-06-18`、`2025-03-26` 協定協商、JSON responses、ping、tools/list、tools/call 及 notifications；沒有獨立 SSE stream，`GET /mcp` 回傳 405。不提供 legacy `/sse` transport。POST 須有 `Accept: application/json, text/event-stream`。

## 用戶端設定

將遠端 MCP URL 設為 `https://<CMS hostname>/mcp`，選擇 OAuth。

預先註冊模式：CMS 管理員在 **MCP 用戶端** 建立資料，填入 client ID、名稱、精確的 redirect URI JSON array、allowedScopes JSON array，並啟用。將同一 client ID 設定給 client。這是 public client，不需要 client secret。只接受 HTTPS callback 或本機 loopback HTTP callback。

需要動態註冊的 client 可開啟 `MCP_DYNAMIC_REGISTRATION_ENABLED=true`，server 會在 metadata 宣告 registration endpoint。每個執行個體每小時最多接受 30 次註冊；此限制不是分散式全域配額，正式服務可在既有 LB 加上全域限流。動態註冊本身不授予資料權限，仍須 Google 登入與逐次授權確認。

必要的授權參數：

```text
response_type=code
client_id=<registered client ID>
redirect_uri=<exact registered URI>
code_challenge=<base64url SHA-256 verifier digest>
code_challenge_method=S256
resource=https://<CMS hostname>/mcp
scope=readr.posts.read readr.posts.write readr.posts.publish
state=<client-generated random state>
```

Token exchange 與 refresh 也須傳入同一個 `resource`。Refresh 使用 `grant_type=refresh_token`、`refresh_token`、`client_id`、`resource`，成功後必須儲存新的 refresh token。不同產品的遠端 MCP/OAuth 設定能力依其版本而異；本次沒有實際連接 ChatGPT 或 Claude 帳戶驗證。

## 22 個 tools

| Scope | Tools |
| --- | --- |
| `readr.posts.read` | `list_recent_posts`, `get_post`, `get_posts`, `search_posts`, `filter_posts`, `search_tags`, `suggest_related_posts`, `convert_to_draftjs`, `list_categories`, `list_authors`, `get_photo` |
| `readr.posts.write` | `upload_image`, `create_post`, `update_post`, `update_post_content`, `update_post_tags`, `set_related_posts`, `create_tag`, `update_tag`, `create_category`, `update_category` |
| `readr.posts.publish` | `publish_post` |

`create_post` 一律建立 draft。`update_post` 可修改已發布文章，但不能更動 `state` 或 `publishTime`。只有 `publish_post` 能發布／排程；未來的 publishTime 寫入既有 `scheduled` 狀態，實際發布仍依現有排程機制。關聯欄位只接受既有 ID 的 connect/disconnect/set，不接受 nested create/update，以防跨越 scope 限制。

圖片支援 base64/data URL，最大解碼尺寸 10 MiB，檢查 JPEG/PNG/WebP/GIF signature，經既有 Keystone Photo upload 欄位寫入。此版本不接受 server-side URL download。回傳 native Draft.js image block，縮圖仍依既有 pipeline 非同步產生。HTML/Markdown 轉換支援基本文字、樣式與區塊，不保證任意 Google Docs 排版完全保真。

## 撤銷與清理

- 停用或刪除 McpClient：該 client 的所有 tokens 立即在下次 request 失效。
- Client 主動撤銷：`POST /oauth/mcp/revoke`，form 或 JSON body 為 `{ "token": "<access or refresh token>", "client_id": "..." }`，撤銷整個 grant。
- MCP metadata/code/token/consent responses 都使用 `no-store`，consent 使用同源 Origin 檢查、一次性 ticket、CMS session 使用者綁定及禁止 iframe 的 CSP。
- `McpRecord` 不開放 GraphQL 查詢或 mutation，Admin UI 也不顯示。只有協定處理器與維運清理工作使用 Prisma 存取。
- 在既有 DB 連線下執行 `yarn mcp:cleanup` 清除到期紀錄。建議由每日 Cloud Run Job / Cloud Scheduler 執行；此變更只提供腳本，不會自動建立排程或公開 HTTP cleanup endpoint。不可提前刪除尚未到期的 used refresh 紀錄，否則失去 replay 檢測證據。

## 驗證

在 `packages/readr` 執行 `yarn test:mcp`。測試使用真正的 Express routing/body parsers 搭配記憶體 HTTP streams，不開監聽埠；資料庫介面為測試替身。涵蓋 metadata、Google 導向、同意／拒絕、CSRF、PKCE、code 競爭、refresh 輪替／replay、撤銷、live User/client 檢查、scope、origin、transport、圖片與 schema projection。部署前仍須在測試環境跑 migration 並實際完成 Google 登入、MCP client 連線與資料庫寫入驗收。

協定參考：
- https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization
- https://modelcontextprotocol.io/specification/2025-11-25/basic/transports

## Session 注入防護檢查

- Google 驗證與 session 建立直接使用共用 `withGoogleAuth`。`authenticationMethod` 只在 Google 驗證完成後由伺服器設定，不從 request、舊 session 或 User 欄位複製。MCP 授權及同意頁檢查 Keystone 驗證過的 session，不能透過 query/body/header 冒充；授權時重新查詢 User 角色。
- `/oauth/mcp/authorize` 與 `/oauth/mcp/consent` 僅接受 CMS cookie，明確拒絕 Authorization header，避免 Keystone 的 Bearer 優先行為覆蓋瀏覽器身分。
- `/mcp` 在建立 Keystone context 前移除傳入的 cookie 與 Authorization，只在專屬 token 驗證器中讀取 Bearer token。驗證成功後才以 DB 中的目前 User 建立操作 context。
- HTTPS Google callback 對應的 CMS session cookie 明確設定 Secure、HttpOnly、SameSite=Lax。
- 17 組測試包含真正 Keystone/Iron 的簽章／加密驗證及真正 Google mini-app 路由；Google 外部 token exchange 與 DB 使用替身。驗證過的失敗情境包含錯誤密鑰、竄改／過期 session、偽造 callback/state/nonce、token 類型混用、query/body/header 注入、Bearer 身分覆蓋、同帳號 Google／密碼登入的授權差異及舊版 session／grant 拒絕。

以上針對程式驗證邊界；沒有檢查正式環境的 secrets、cookie headers 或 LB 設定，也不是已完成線上滲透測試。被竊取的有效 bearer token 在到期／撤銷前仍可能被重放，SESSION_SECRET 洩漏也可能導致 session 偽造；此版本不提供裝置綁定或 DPoP。
