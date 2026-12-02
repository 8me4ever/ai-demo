# AI 质检照片对比 Demo

本地运行需要 Node.js 24 和 pnpm。

```sh
pnpm install --frozen-lockfile
pnpm start
```

打开 [本地 Demo](http://127.0.0.1:5186)。在「标准样片」拍摄或选择同一位置的干净参考照片，点击「上传样片」。在「保洁现场」拍摄或选择待检照片，可在调用前标注有无毛发或两图是否一致，再点击「双图识别」。页面显示单项得分、通过状态和识别结论，并按检查类型记录判断准确情况、无法确认与技术失败。测试统计保存在页面内，刷新页面或更换样片后重新计数。

默认使用固定结果模拟器，联通界面与上传校验。新拍或上传的照片保存在进程内存，关闭进程即清空。案例照片由本机案例目录加载。输入为 JPEG 或 PNG，单张 6 MiB、2,000 万像素以内。照片按模型输入规格处理：旋转纠正、最长边 1,600 像素、JPEG 质量 85，去除原 EXIF。Demo 进程独立启动，无需数据库或酒店配置。

如需在同一可信局域网用手机验证原生相机，设置 `HAIR_DEMO_HOST` 为电脑的具体局域网 IPv4、设置至少 16 字符的临时 `HAIR_DEMO_ACCESS_CODE`，在手机访问启动时的地址并输入访问码。此模式用普通 HTTP，只支持本地模拟与合成测试图。回环地址支持授权使用电脑相机，也可以选择已拍照片。

## 合成检查项示例

```sh
pnpm run sample
cp .env.example .env.hair-demo
pnpm start
```

示例含床品毛发与茶水台一致性两项，图片由脚本生成到被 Git 忽略的目录。页面可分别查看、替换样片和编辑判定标准。示例默认用本地模拟，可从页头填写 DeepSeek Key 试跑合成图。Fold-X 同步对比使用获准的接口地址和图像 Key。

运行 `pnpm run verify` 可检查类型和重放全部 Demo 测试，测试使用合成图与接口替身。

## 导入本地房型案例

在 `.env.hair-demo` 设置 `HAIR_DEMO_CASE_CONFIG` 指向一个本地 JSON 文件。选择检查项后查看该项的配置样片，再载入同一项的案例现场照或重新拍摄。每次识别都绑定当前检查项的两张图。

```json
{
  "title": "合成大床房",
  "items": [
    {
      "id": "basin",
      "title": "洗手盆近景",
      "check": "match",
      "criteria": [
        { "id": "surface", "description": "盆体光亮洁净，无可见污渍或积水。" }
      ],
      "reference": "basin-reference.jpg",
      "scene": "basin-scene.jpg"
    }
  ]
}
```

`check` 取 `match`（与样片的一致性，默认）或 `hair`（毛发检查）。床品可使用毛发检查，其他项可使用一致性检查。`reference` 必填，`scene` 可选。两者填写 JSON 同目录的照片文件名。选择某个项目后，可在照片上方直接编辑该项的检查点文字及已有现场提示。点击「保存标准」写回本机案例文件，下次识别即使用新版本。切换项目时未保存的编辑留在当前页面，点「取消修改」可恢复已保存版本。一致性项目可配置最多 12 条 `criteria`，每条有唯一 ID 与短描述。可选的 `manualReview` 只在页面提示现场核对。「恢复配置样片」还原该项的默认图片。私有案例放在 Git 忽略的 `.d1/`，案例仅通过回环地址访问。

## Fold-X 床品毛发检测

在本机 `.env.hair-demo` 加入 `HAIR_DEMO_FOLDX_MODE=mock`，重启并选择「床品」。演示发送现场照、取得任务号并接收独立本机端口上的模拟回调。页面显示任务号、检测框数和单项评分。默认回调模拟检测到毛发，可将 `HAIR_DEMO_FOLDX_MOCK_RESULT` 设为 `none` 或 `error` 来验证另外两种状态。此模式只用本机回环，无需公网入口或供应商凭证。

在页面顶部展开「Fold-X API 凭证」，可分别填写 API Token 和图像 Key。点击「保存到本次运行」后只显示填写状态，留空的字段保留上次设置。网页填写的值留在当前服务进程，可用「清除凭证」删除，也会在重启后清空。环境变量可作为启动预置。模拟模式不使用提交的凭证。

真实服务使用供应方提供的获准接口地址提交单张现场照。保洁页仍显示样片供人工对照。床品用 Fold-X，其余项目使用原来配置的一致性模型。经批准的公网 HTTPS 入口只转发回调路径到本机回环接收器（默认 5188），Demo 页面仍监听 5186。公网入口由调用方提供，未准备时使用本机模拟。

```dotenv
HAIR_DEMO_FOLDX_MODE=gateway
HAIR_DEMO_GATEWAY_APPROVED=1
HAIR_DEMO_FOLDX_API_BASE=https://approved-model-gateway.example/hair
HAIR_DEMO_FOLDX_CALLBACK_BASE=https://approved-callback-gateway.example/foldx/callback
```

真实识别前在页面填写两项凭证，或用 `HAIR_DEMO_FOLDX_TOKEN` 和 `HAIR_DEMO_FOLDX_IMAGE_KEY` 进行启动预置。回调路径下按每次提交生成随机关联码。接收器校验关联码、任务号、图像尺寸和检测框，再保存至本机 SQLite 并确认。数据库存放任务标识和检测结果摘要，本机模拟与真实网关使用独立文件。收到回调之前可以用同一张照片继续查询，已提交的任务不会因等待超时而自动重发。待处理记录 24 小时后失效。按本机规则，有毛发框记 0 分，无毛发框记 10 分。疑似电线单独提示。供应商报告失败时页面显示技术错误。

## Fold-X 参考图同步对比

`HAIR_DEMO_FOLDX_COMPARE_URL` 填获准服务的完整 `/v1/image/compare` HTTPS 地址，启用后所有一致性检查都走此接口。页面「图像 Key」作为唯一的 Bearer 凭证，床品继续按床品的 Fold-X 回调模式运行。对比接口同步返回，无需公网回调。

已配置检查标准的项目将样片、现场照和各检查点在同一请求提交，按 ID 关联模型结果。页面逐条显示模型得分和阈值。所有可见检查点达到阈值记 10 分，否则记 0 分，质检仍以 9 分为通过线。未配置检查标准时使用通用对比问题。异味、功能和实际开合等人工核对项在页面提示。页面可点击「用合成图实测对比接口」验证凭证与真实响应。案例照片外发获准后，可在本机配置 `HAIR_DEMO_FOLDX_SEND_CASE_PHOTOS=1` 开启当前案例的送检。

## 配置真实模型

在项目根目录创建本地 `.env.hair-demo`，仓库忽略此文件。获准的网关、外发数据范围和模型标识核对后再启用。在未取得正式照片外发许可前，仅使用合成测试图。

```dotenv
HAIR_DEMO_MODEL_MODE=gateway
HAIR_DEMO_GATEWAY_APPROVED=1
HAIR_DEMO_GATEWAY_PROTOCOL=image-pair
HAIR_DEMO_GATEWAY_URL=https://approved-gateway.example/v1/check-hair
HAIR_DEMO_MATCH_GATEWAY_URL=https://approved-gateway.example/v1/check-consistency
HAIR_DEMO_API_KEY=
HAIR_DEMO_MAX_CALLS=30
```

`image-pair` 是为候选模型预留的双图协议。请求 JSON 仅含 `referenceImage`（标准样片）和 `sceneImage`（现场照），两者为 JPEG data URL。两类响应都须返回 `score`（0–10 的整数）。毛发检查走 `HAIR_DEMO_GATEWAY_URL`，响应为 `quantity`（整数或 `null`）、`visibility`（`full`、`partial`、`none`）和 `occluded`（布尔值）。一致性检查走 `HAIR_DEMO_MATCH_GATEWAY_URL`，响应为 `matches`（布尔值或 `null`），可选 `observedValue` 说明可见差异。厂商接口确定后可在 [HairModel](src/model.ts) 内适配字段和编码。

如需运行旧豆包作对照，将协议设为 `chat-completions` 并填写完整的 HTTPS Chat Completions 地址。两类检查可共用该地址，适配器发送两张图和各自的固定任务指令，默认模型 ID 为 `doubao-seed-2-0-pro-260215`。Key 在服务端以 Bearer 方式注入。网关模式绑定回环，每次运行默认最多调用 30 次，单次推理限 30 秒。

### DeepSeek 与 Fold-X 并行对照

在「DeepSeek API 凭证」填 Key 并点击「保存到本次运行」，再点「用合成图试跑」。页面显示人工答案和各模型的分数、结论、耗时。试跑使用颜色方块组成的合成样片和少一个方块的现场图。填写 Fold-X 图像 Key 后，两路收到同一组合成图。DeepSeek Key 只留在当前本机进程，可在页面清除。官方 `deepseek-flash` 通过 Chat Completions 直接接受两张图片，无需公网回调或图片 URL。[DeepSeek 视觉接口](https://api-docs.deepseek.com/guides/vision/)

实际案例照片的 DeepSeek 送检需单独批准，并配置公司批准的网关 `HAIR_DEMO_DEEPSEEK_GATEWAY_URL` 和 `HAIR_DEMO_DEEPSEEK_SEND_CASE_PHOTOS=1`。默认官方接口可试跑合成图。启用案例后勾选「同时用 DeepSeek 对照」，上传一次现场照。两路使用同一次预处理的照片和同样的达标线。非床品判断与样片一致性。床品只查毛发，DeepSeek 接收两张图，Fold-X 床品接口只接收现场图。在本机运行 Fold-X 模拟时，页面单独标明模拟状态。

每个检查项满分 10 分，服务端以 9 分为达标线。无法确认记 0 分，模型响应错误单独计为技术失败。一致性检查输出「与样片一致」「与样片不一致」或「无法确认」。毛发检查以可见性和数量字段为依据。完全可见、无遮挡且明确返回零根，显示「未识别到毛发」；正数显示「有毛发」。遮挡或信息不足显示「无法确认」。接口错误和超时单独计作技术失败。建议用不同光照的合成有毛发与无毛发对照图，人工标签在查看模型结果前填写。

## 本地 HTTP 接口

所有接口使用 `X-Demo-Request: 1`；启用临时访问码时，同时发送 `X-Demo-Access`。案例按 `X-Demo-Item` 指定项目，省略时使用第一项。照片请求体是原始 JPEG 或 PNG 字节，带对应的 `Content-Type`。

| 方法与路径 | 行为 |
| --- | --- |
| `GET/PUT/DELETE /api/demo/foldx-credentials` | 查看本次运行已填状态、更新一项或两项、清除凭证 |
| `POST /api/demo/foldx-compare-probe` | 服务器生成合成图并实际调用同步对比接口 |
| `GET/PUT/DELETE /api/demo/deepseek-credentials` | 查看有无 Key、更新或清除。响应仅有状态 |
| `POST /api/demo/deepseek-probe` | 使用预期不一致的两张合成图调用 DeepSeek。有 Fold-X 图像 Key 时并行比较 |
| `PUT /api/demo/standards` | 保存所选项检查点文字。请求需带 `X-Demo-Standards-Version` |
| `GET /api/demo/state` | 模式、模型、房型检查项与所选项的样片 ID 和尺寸 |
| `POST /api/demo/reference` | 上传并替换当前样片，返回样片 ID |
| `GET /api/demo/reference/:id` | 读取当前样片的模型规格 JPEG 预览 |
| `DELETE /api/demo/reference` | 恢复当前项的案例默认配置。普通模式清除样片 |
| `GET /api/demo/case-scene` | 读取当前检查项的案例现场照 |
| `POST /api/demo/analyze` | 上传现场照并识别，须附 `X-Demo-Reference` 绑定当前样片 ID。返回结论、观察、模型及推理毫秒数。附 `X-Demo-Compare: 1` 时返回 `foldx`、`comparison` 两个结果，分别带成功或错误状态 |

`409 DEMO_REFERENCE_REQUIRED` 表示须上传样片，`409 DEMO_REFERENCE_CHANGED` 表示需先刷新样片，`503 DEMO_MODEL_NOT_CONFIGURED` 表示当前类型的网关未配置，`502 DEMO_MODEL_RESULT_INVALID` 表示结果结构不匹配，`502 DEMO_MODEL_UNAVAILABLE` 表示网关请求失败，`504 DEMO_MODEL_TIMEOUT` 表示推理超时。`504 DEMO_FOLDX_PENDING` 表示暂未收到 Fold-X 回调。按 `X-Request-Id` 标识本次操作。HTTP 响应和控制台不输出密钥、网关原始报错或模型请求体。
