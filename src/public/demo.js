const get = (id) => document.getElementById(id);
const labels = { present: "有毛发", absent: "未识别到毛发", match: "与样片一致", mismatch: "与样片不一致", uncertain: "无法确认" };
const checks = {
  hair: { title: "毛发检查", positive: "present", negative: "absent", truth: ["有毛发", "无毛发"],
    metrics: ["命中", "误报", "漏报", "正确判无"] },
  match: { title: "一致性检查", positive: "match", negative: "mismatch", truth: ["与样片一致", "与样片不一致"],
    metrics: ["正确判一致", "误判一致", "误判不一致", "正确判不一致"] },
};
const comparisonMetrics = ["true-positive", "false-positive", "false-negative", "true-negative"];
const visibility = { full: "清晰可见", partial: "部分可见", none: "不可见" };
const photoTypes = ["reference", "scene"];
const pickers = ["reference-camera", "reference-file", "scene-camera", "scene-file"];
let accessCode = "";
let reference;
let referenceSource;
let referenceReady = false;
let caseTitle;
let items = [];
let activeItem;
let selectedReference;
let scene;
let busy = false;
let camera;
let counts = emptyCounts();
let savedCredentials;
let savingCredentials = false;
let probingCompare = false;
let compareEnabled = false;
let parallelAvailable = false;
let deepseekReady = false;
const standardDrafts = new Map();

function emptyCounts() {
  return { complete: 0, labeled: 0, "true-positive": 0, "false-positive": 0,
    "false-negative": 0, "true-negative": 0, "uncertain-count": 0, "failure-count": 0 };
}

function setAlert(id, message = "") {
  const element = get(id);
  element.textContent = message;
  element.hidden = !message;
}

function report(message) {
  get("no-result").textContent = message;
  get("no-result").hidden = false;
  get("outcome").hidden = true;
  get("primary-model-title").hidden = true;
  get("comparison-model-outcome").hidden = true;
  get("metrics-title").textContent = "当前检查项统计";
}

function showPhoto(type, file) {
  const image = get(type + "-photo");
  if (image.dataset.url) URL.revokeObjectURL(image.dataset.url);
  if (file) {
    image.dataset.url = URL.createObjectURL(file);
    image.src = image.dataset.url;
  } else {
    delete image.dataset.url;
    image.removeAttribute("src");
  }
  image.hidden = !file;
  get(type + "-empty").hidden = Boolean(file);
}

function controls() {
  get("reference-upload").disabled = busy || !selectedReference;
  get("reference-clear").disabled = busy || !reference ||
    (Boolean(caseTitle) && referenceSource === "preset");
  get("case-scene").disabled = busy;
  for (const button of get("item-list").children) button.disabled = busy;
  get("reference-refresh").disabled = busy;
  get("analyze").disabled = busy || !referenceReady || !reference || Boolean(selectedReference) || !scene || standardDrafts.has(activeItem?.id);
  get("truth").disabled = busy;
  get("parallel-models").disabled = busy || !parallelAvailable;
  get("deepseek-save").disabled = busy;
  get("deepseek-clear").disabled = busy || !deepseekReady;
  get("deepseek-probe").disabled = busy || !deepseekReady;
  for (const name of pickers) get(name).disabled = busy;
  for (const type of photoTypes) get(type + "-web-camera").disabled = busy;
  get("standards-save").disabled = busy || !standardDrafts.has(activeItem?.id);
  get("standards-cancel").disabled = busy || !standardDrafts.has(activeItem?.id);
  for (const input of get("check-standards").querySelectorAll("textarea")) input.disabled = busy;
}

async function api(path, options = {}) {
  const response = await fetch("/api/demo" + path, {
    ...options,
    headers: { "X-Demo-Request": "1", ...(activeItem && { "X-Demo-Item": activeItem.id }), ...(accessCode && { "X-Demo-Access": accessCode }), ...options.headers },
  });
  if (response.ok) return response;
  const body = await response.json().catch(() => ({}));
  throw Object.assign(new Error(body.message || "请求失败，请重试。"), { status: response.status,
    code: body.code, requestId: body.requestId });
}

function describe(error) {
  return (error.message || "本地连接失败，请重试。") + (error.requestId ? " 请求号 " + error.requestId : "");
}

function renderCounts() {
  get("metrics-summary").textContent = "完成 " + counts.complete + " 次 · 人工标注 " + counts.labeled + " 次";
  for (const name of ["true-positive", "false-positive", "false-negative", "true-negative", "uncertain-count", "failure-count"]) {
    get(name).textContent = counts[name];
  }
}

async function loadReference(next, source) {
  const changed = reference?.id !== next?.id;
  referenceReady = false;
  reference = undefined;
  selectedReference = undefined;
  referenceSource = source;
  showPhoto("reference");
  get("reference-state").textContent = next ? "正在读取样片" : "未上传";
  if (changed) {
    counts = emptyCounts();
    renderCounts();
    report("现场照片识别完成后，结果显示在这里。");
  }
  if (next) {
    const response = await api("/reference/" + next.id);
    showPhoto("reference", await response.blob());
    reference = next;
    const label = source === "preset" ? "配置样片" : "已上传";
    get("reference-state").textContent = label + " · " + next.width + " × " + next.height;
  }
  referenceReady = true;
}

function savedStandards(item) {
  return { descriptions: (item.criteria ?? []).map(({ description }) => description),
    manualReview: item.manualReview ?? "" };
}

function renderStandards(item) {
  get("check-standards").hidden = !item.standardsVersion;
  setAlert("standards-error");
  get("standards-status").textContent = standardDrafts.has(item.id) ? "有未保存修改" : "";
  const draft = standardDrafts.get(item.id)?.values ?? savedStandards(item);
  get("check-standards-fields").replaceChildren(...draft.descriptions.map((description, index) => {
    const label = document.createElement("label");
    const input = document.createElement("textarea");
    input.rows = 3;
    input.maxLength = 600;
    input.required = true;
    input.value = description;
    label.append("检查点 " + (index + 1), input);
    return label;
  }));
  get("check-manual-label").textContent = item.check === "hair"
    ? "现场提示（毛发检测使用图片）" : "现场核对备注（选填）";
  get("check-manual-field").hidden = item.check !== "hair" && !item.manualReview && !draft.manualReview;
  get("check-manual-review").value = draft.manualReview;
  controls();
}

get("check-standards").addEventListener("input", () => {
  const before = standardDrafts.get(activeItem.id);
  const values = {
    descriptions: [...get("check-standards-fields").querySelectorAll("textarea")].map(input => input.value),
    manualReview: get("check-manual-review").value,
  };
  if (JSON.stringify(values) === JSON.stringify(savedStandards(activeItem))) standardDrafts.delete(activeItem.id);
  else standardDrafts.set(activeItem.id, { values, version: before?.version ?? activeItem.standardsVersion });
  get("standards-status").textContent = standardDrafts.has(activeItem.id) ? "有未保存修改" : "";
  setAlert("standards-error");
  controls();
});

get("standards-cancel").addEventListener("click", () => {
  standardDrafts.delete(activeItem.id);
  renderStandards(activeItem);
});

get("check-standards").addEventListener("submit", event => {
  event.preventDefault();
  const draft = standardDrafts.get(activeItem.id);
  if (!draft) return;
  void perform("standards", async () => {
    const response = await api("/standards", { method: "PUT", headers: {
      "Content-Type": "application/json", "X-Demo-Standards-Version": draft.version,
    }, body: JSON.stringify(draft.values) });
    const saved = await response.json();
    activeItem.criteria = saved.criteria;
    activeItem.manualReview = saved.manualReview;
    activeItem.standardsVersion = saved.standardsVersion;
    standardDrafts.delete(activeItem.id);
    renderStandards(activeItem);
    get("standards-status").textContent = "标准已保存";
    counts = emptyCounts();
    renderCounts();
    report("已保存新标准，可重新识别现场照片。");
  });
});

function renderItem() {
  const check = checks[activeItem.check];
  renderStandards(activeItem);
  get("check-kind").textContent = check.title;
  get("truth").replaceChildren(new Option("未标注", ""), new Option(check.truth[0], check.positive),
    new Option(check.truth[1], check.negative));
  for (const [index, metric] of comparisonMetrics.entries()) get(metric + "-label").textContent = check.metrics[index];
  if (!caseTitle) return;
  for (const button of get("item-list").children) {
    button.setAttribute("aria-pressed", String(button.dataset.item === activeItem.id));
  }
  get("reference-clear").textContent = "恢复配置样片";
  get("case-scene").hidden = !activeItem.hasScene;
}

function configure(state) {
  caseTitle = state.caseTitle;
  items = state.items;
  activeItem = items[0];
  if (!caseTitle) {
    renderItem();
    return;
  }
  get("configuration").hidden = false;
  get("case-title").textContent = caseTitle;
  const paired = items.filter(item => item.hasReference && item.hasScene).length;
  get("config-summary").textContent = items.length + " 个检查项 · " + paired + " 组已配对照片";
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.item = item.id;
    button.textContent = item.title;
    button.addEventListener("click", () => {
      if (activeItem === item) return;
      void perform("reference", async () => {
        activeItem = item;
        scene = undefined;
        showPhoto("scene");
        get("truth").value = "";
        get("scene-state").textContent = "未拍摄";
        counts = emptyCounts();
        renderCounts();
        report("现场照片识别完成后，结果显示在这里。");
        setAlert("scene-error");
        renderItem();
        await refreshReference();
        if (item.hasScene) await loadCaseScene();
      });
    });
    get("item-list").append(button);
  }
  renderItem();
}

async function connect() {
  if (busy) return;
  busy = true;
  controls();
  setAlert("connection-error");
  try {
    const state = await (await api("/state")).json();
    showMode(state);
    showFoldxSettings(state);
    get("access").hidden = true;
    get("photos").hidden = false;
    get("results").hidden = false;
    configure(state);
    await loadReference(state.reference, state.referenceSource);
    if (activeItem.hasScene) await loadCaseScene();
  } catch (error) {
    if (error.status === 401) {
      get("access").hidden = false;
      get("mode").textContent = "本地访问码";
      if (accessCode) setAlert("connection-error", describe(error));
    } else {
      get("mode").textContent = "连接失败";
      setAlert("connection-error", describe(error));
    }
  } finally {
    busy = false;
    controls();
  }
}

function selectPhoto(type, input) {
  const file = input.files[0];
  input.value = "";
  if (file) acceptPhoto(type, file);
}

function acceptPhoto(type, file) {
  if (!["image/jpeg", "image/png"].includes(file.type) || file.size > 6 * 1024 * 1024) {
    setAlert(type + "-error", "请选择不超过 6 MiB 的 JPEG 或 PNG 照片。");
    return;
  }
  setAlert(type + "-error");
  if (type === "reference") {
    selectedReference = file;
    get("reference-state").textContent = "待上传";
  } else {
    scene = file;
    get("scene-state").textContent = "待识别";
    get("truth").value = "";
    report("照片已就绪，点击「双图识别」。");
  }
  showPhoto(type, file);
  controls();
}

async function perform(type, operation) {
  if (busy) return;
  busy = true;
  controls();
  setAlert(type + "-error");
  try {
    await operation();
  } catch (error) {
    setAlert(type + "-error", describe(error));
  } finally {
    busy = false;
    controls();
  }
}

function showFoldxSettings(state) {
  compareEnabled = state.foldxCompareEnabled;
  const enabled = Boolean(state.foldxMode || compareEnabled);
  get("foldx-settings").hidden = !enabled;
  if (!enabled) return;
  get("foldx-compare-probe").hidden = !compareEnabled;
  const hairNote = state.foldxMode === "fixture" ? "床品仍使用本地回调模拟。" : "";
  const compareNote = compareEnabled ? "参考图对比只需图像 Key，结果直接返回。"
    + (state.foldxCompareCaseProtected ? "当前可用合成图实测，案例照片需获准后送检。" : "") : "";
  get("foldx-credentials-note").textContent = compareNote + (compareNote || hairNote ? hairNote : "凭证用于下一次真实识别。");
  showCredentialStatus(state.foldxCredentials);
}

function showCredentialStatus(status) {
  savedCredentials = status;
  get("foldx-credentials-status").textContent = "API Token " + (status.hasToken ? "已填写" : "未填写") +
    " · 图像 Key " + (status.hasImageKey ? "已填写" : "未填写");
  credentialControls();
}

function credentialControls() {
  get("foldx-save").disabled = savingCredentials;
  get("foldx-clear").disabled = savingCredentials || !(savedCredentials?.hasToken || savedCredentials?.hasImageKey);
  get("foldx-compare-probe").disabled = savingCredentials || probingCompare || !savedCredentials?.hasImageKey;
}

async function changeCredentials(method, values) {
  if (savingCredentials) return;
  savingCredentials = true;
  credentialControls();
  setAlert("foldx-credentials-error");
  try {
    const response = await api("/foldx-credentials", {
      method, ...(values && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(values) }),
    });
    showCredentialStatus(await response.json());
    get("foldx-form").reset();
  } catch (error) {
    setAlert("foldx-credentials-error", describe(error));
  } finally {
    savingCredentials = false;
    credentialControls();
  }
}

get("foldx-form").addEventListener("submit", event => {
  event.preventDefault();
  const token = get("foldx-token").value.trim();
  const imageKey = get("foldx-key").value.trim();
  if (!token && !imageKey) return setAlert("foldx-credentials-error", "请填写 API Token 或图像 Key。");
  void changeCredentials("PUT", { ...(token && { token }), ...(imageKey && { imageKey }) });
});
get("foldx-clear").addEventListener("click", () => void changeCredentials("DELETE"));

function compareConfidence(data) {
  return "模型得分 " + (data.confidence * 100).toFixed(1) + "% · 阈值 " + (data.threshold * 100).toFixed(1) + "%";
}

get("foldx-compare-probe").addEventListener("click", async () => {
  if (probingCompare) return;
  probingCompare = true;
  credentialControls();
  const status = get("foldx-probe-result");
  status.hidden = false;
  status.textContent = "正在用两张合成图调用 Fold-X…";
  try {
    const result = await (await api("/foldx-compare-probe", { method: "POST" })).json();
    status.textContent = "真实模型已返回 · " + compareConfidence(result.providerComparison) +
      " · " + result.score + " / " + result.maxScore + " 分 · " + (result.passed ? "通过" : "不通过");
  } catch (error) {
    status.textContent = describe(error);
  } finally {
    probingCompare = false;
    credentialControls();
  }
});

function comparisonName(provider) {
  return provider === "deepseek" ? "DeepSeek" : provider === "doubao" ? "豆包" : "对照模型";
}

function showDeepSeekSettings(config) {
  get("deepseek-settings").hidden = !config;
  deepseekReady = Boolean(config?.hasKey);
  if (!config) return;
  get("deepseek-status").textContent = config.model + (config.hasKey ? " · Key 已保存" : " · 未填写 Key") +
    (config.caseBlocked ? " · 当前可试跑合成图" : "");
}

async function saveDeepSeekKey(method, apiKey) {
  await perform("deepseek", async () => {
    await api("/deepseek-credentials", { method, ...(apiKey && { headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey }) }) });
    get("deepseek-form").reset();
    get("deepseek-probe-result").hidden = true;
    showMode(await (await api("/state")).json());
  });
}

get("deepseek-form").addEventListener("submit", event => {
  event.preventDefault();
  const apiKey = get("deepseek-key").value.trim();
  if (apiKey) void saveDeepSeekKey("PUT", apiKey);
});
get("deepseek-clear").addEventListener("click", () => void saveDeepSeekKey("DELETE"));
get("deepseek-probe").addEventListener("click", () => void perform("deepseek", async () => {
  const output = get("deepseek-probe-result");
  output.hidden = false;
  output.textContent = "正在用两张合成图试跑…";
  try {
    const { comparison, foldx } = await (await api("/deepseek-probe", { method: "POST" })).json();
    const line = (name, value) => {
      if (!value) return name + " · 未运行（请先填写图像 Key）";
      if (!value.ok) return name + " · " + describe(value);
      const result = value.result;
      return name + " · " + labels[result.verdict] + " · " + result.score + " / " + result.maxScore + " 分 · " +
        result.inferenceMs + " ms" + (result.observation.observedValue ? " · " + result.observation.observedValue : "");
    };
    output.textContent = ["合成图人工答案 · 不一致（现场图少一个色块）",
      line("DeepSeek", comparison), line("Fold-X", foldx)].join("\n");
  } catch (error) {
    output.hidden = true;
    throw error;
  }
}));

function showMode(state) {
  showDeepSeekSettings(state.deepseek);
  const parallel = state.comparison;
  const name = comparisonName(parallel?.provider);
  get("comparison-toggle-label").textContent = "同时用" + name + "对照";
  parallelAvailable = Boolean(parallel?.enabled);
  get("parallel-options").hidden = !parallel;
  if (!parallelAvailable) get("parallel-models").checked = false;
  get("parallel-note").textContent = !parallel ? "" : !parallel.ready ? "配置" + name + "凭证后可开启。"
    : parallel.caseBlocked ? "当前案例尚未开启" + name + "送检授权。"
      : parallel.foldxBlocked ? "当前案例尚未开启 Fold-X 送检授权。"
        : parallel.foldxMode === "fixture" ? "当前 Fold-X 为本地模拟。"
          : "同一组样片和现场照将并行识别。";
  get("mode").textContent = state.mode === "gateway" ? "实际模型 · " + state.model
    : state.provider === "foldx" ? "Fold-X · 本地回调模拟" : "本地模拟 · 固定结果";
}

async function refreshReference() {
  const state = await (await api("/state")).json();
  showMode(state);
  const saved = state.items.find(item => item.id === activeItem.id);
  if (saved && saved.standardsVersion !== activeItem.standardsVersion) {
    Object.assign(activeItem, { ...saved, manualReview: saved.manualReview });
    renderStandards(activeItem);
  }
  await loadReference(state.reference, state.referenceSource);
}

function renderCriterionFindings(checks) {
  const list = get("compare-checks");
  list.hidden = !checks?.length;
  list.replaceChildren(...(checks ?? []).map(check => {
    const entry = document.createElement("li");
    entry.textContent = check.description;
    const note = document.createElement("small");
    note.textContent = (check.matches ? "已确认" : "未确认") + " · " + compareConfidence(check);
    note.dataset.confirmed = String(check.matches);
    entry.append(document.createElement("br"), note);
    return entry;
  }));
}

function renderResult(result, truth) {
  const status = result.verdict;
  const data = result.observation;
  const check = checks[result.check];
  const hair = result.check === "hair";
  counts.complete++;
  if (truth) counts.labeled++;
  if (status === "uncertain") counts["uncertain-count"]++;
  else if (truth === check.positive) counts[status === truth ? "true-positive" : "false-negative"]++;
  else if (truth === check.negative) counts[status === truth ? "true-negative" : "false-positive"]++;
  renderCounts();

  get("score").textContent = result.score + " / " + result.maxScore + " 分";
  const passState = get("pass-state");
  passState.textContent = result.passed ? "通过" : "不通过";
  passState.dataset.passed = String(result.passed);
  passState.title = result.passScore + " 分达标";
  const criterionFindings = result.providerComparison?.checks;
  renderCriterionFindings(criterionFindings);
  get("verdict").textContent = criterionFindings ? (result.passed ? "符合检查标准" : "有标准未确认达标")
    : result.providerComparison && status === "mismatch" ? "未达到一致性阈值" : labels[status];
  get("compare-confidence-row").hidden = !result.providerComparison || Boolean(criterionFindings);
  if (result.providerComparison) get("compare-confidence").textContent = compareConfidence(result.providerComparison);
  get("verdict").dataset.verdict = status;
  get("observation").textContent = data.observedValue;
  get("observation").hidden = !data.observedValue;
  get("hair-quantity").hidden = !hair;
  get("hair-visibility").hidden = !hair;
  if (hair) {
    const foldx = result.provider === "foldx";
    get("hair-quantity-label").textContent = foldx ? "毛发检测框" : "可见毛发数量";
    get("quantity").textContent = status === "uncertain" ? "—" : data.quantity + (foldx ? " 个" : " 根");
    get("visibility").textContent = visibility[data.visibility];
  }
  get("latency").textContent = result.inferenceMs + " ms";
  get("comparison").textContent = !truth ? "未标注" : status === "uncertain" ? "无法对照"
    : status === truth ? "与人工标注一致" : "与人工标注不一致";
  get("request-id").textContent = "请求号 " + result.requestId;
  get("provider-job").textContent = result.providerJobId ? "Fold-X 任务号 " + result.providerJobId : "";
  get("provider-job").hidden = !result.providerJobId;
  get("no-result").hidden = true;
  get("outcome").hidden = false;
}

function renderParallel({ foldx, comparison }, truth) {
  if (foldx.ok) renderResult(foldx.result, truth);
  else {
    report(describe(foldx));
    if (foldx.code !== "DEMO_FOLDX_PENDING") {
      counts["failure-count"]++;
      renderCounts();
    }
  }
  const primary = foldx.ok ? foldx.result : foldx;
  const secondary = comparison.ok ? comparison.result : comparison;
  get("primary-model-title").textContent = primary.mode === "fixture" ? "Fold-X · 本地模拟" : "Fold-X · 实际模型";
  get("primary-model-title").hidden = false;
  get("comparison-model-model-title").textContent = comparisonName(secondary.provider) + " · " + secondary.model;
  get("comparison-model-outcome").hidden = false;
  get("metrics-title").textContent = "Fold-X 检查项统计";
  get("comparison-model-result").hidden = !comparison.ok;
  setAlert("comparison-model-error", comparison.ok ? "" : describe(comparison));
  if (!comparison.ok) return;

  const data = comparison.result;
  get("comparison-model-score").textContent = data.score + " / " + data.maxScore + " 分";
  const pass = get("comparison-model-pass");
  pass.textContent = data.passed ? "通过" : "不通过";
  pass.dataset.passed = String(data.passed);
  pass.title = data.passScore + " 分达标";
  const verdict = get("comparison-model-verdict");
  verdict.textContent = labels[data.verdict];
  verdict.dataset.verdict = data.verdict;
  get("comparison-model-observation").textContent = data.observation.observedValue;
  get("comparison-model-hair-row").hidden = data.check !== "hair";
  get("comparison-model-hair").textContent = data.observation.quantity == null ? "—" : data.observation.quantity + " 根";
  get("comparison-model-latency").textContent = data.inferenceMs + " ms";
  get("comparison-model-truth").textContent = !truth ? "未标注" : data.verdict === "uncertain" ? "无法对照"
    : data.verdict === truth ? "与人工标注一致" : "与人工标注不一致";
}

async function openCamera(type) {
  const dialog = get("camera-dialog");
  const video = get("camera-preview");
  const capture = get("capture");
  const request = { type, stream: undefined };
  camera = request;
  get("camera-title").textContent = type === "reference" ? "拍摄样片" : "保洁现场拍照";
  setAlert("camera-error");
  capture.disabled = true;
  dialog.showModal();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 } },
    });
    if (camera !== request || !dialog.open) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    request.stream = stream;
    video.srcObject = stream;
    await video.play();
    if (camera === request) capture.disabled = false;
  } catch {
    if (camera === request && dialog.open) setAlert("camera-error", "无法打开相机。请检查相机权限，或关闭后选择已拍照片。");
  }
}

const cameraDialog = get("camera-dialog");
get("camera-close").addEventListener("click", () => cameraDialog.close());
cameraDialog.addEventListener("close", () => {
  camera?.stream?.getTracks().forEach(track => track.stop());
  camera = undefined;
  get("camera-preview").srcObject = null;
});
get("capture").addEventListener("click", () => {
  const current = camera;
  const video = get("camera-preview");
  if (!current || !video.videoWidth) return;
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext("2d");
  if (!context) return setAlert("camera-error", "无法生成照片，请重新拍摄。");
  context.drawImage(video, 0, 0);
  canvas.toBlob(blob => {
    if (camera !== current || !cameraDialog.open) return;
    if (!blob) return setAlert("camera-error", "无法生成照片，请重新拍摄。");
    acceptPhoto(current.type, blob);
    cameraDialog.close();
  }, "image/jpeg", 0.94);
});
if (navigator.mediaDevices?.getUserMedia && navigator.maxTouchPoints === 0) {
  for (const type of photoTypes) {
    get(type + "-native-camera").hidden = true;
    const button = get(type + "-web-camera");
    button.hidden = false;
    button.addEventListener("click", () => void openCamera(type));
  }
}

for (const name of pickers) get(name).addEventListener("change", (event) => selectPhoto(name.split("-")[0], event.currentTarget));

get("access-form").addEventListener("submit", (event) => {
  event.preventDefault();
  accessCode = get("access-code").value;
  void connect();
});
get("reference-upload").addEventListener("click", () => {
  if (!selectedReference) return;
  void perform("reference", async () => {
    const response = await api("/reference", { method: "POST", body: selectedReference });
    const state = await response.json();
    await loadReference(state.reference, state.referenceSource);
  });
});
get("reference-refresh").addEventListener("click", () => void perform("reference", refreshReference));
get("reference-clear").addEventListener("click", () => void perform("reference", async () => {
  const state = await (await api("/reference", { method: "DELETE" })).json();
  await loadReference(state.reference, state.referenceSource);
}));
async function loadCaseScene() {
  const photo = await api("/case-scene");
  acceptPhoto("scene", await photo.blob());
  get("scene-state").textContent = "案例现场照 · 待识别";
}

get("case-scene").addEventListener("click", () => void perform("scene", loadCaseScene));
get("analyze").addEventListener("click", () => {
  if (!scene || !referenceReady || !reference || standardDrafts.has(activeItem.id)) return;
  const truth = get("truth").value;
  const paired = parallelAvailable && get("parallel-models").checked;
  void perform("scene", async () => {
    get("scene-state").textContent = "正在识别";
    report(paired ? "正在上传现场照片并等待两路识别。" : "正在上传现场照片并等待识别。");
    try {
      const response = await api("/analyze", { method: "POST", body: scene,
        headers: { "X-Demo-Reference": reference.id, ...(paired && { "X-Demo-Compare": "1" }),
          ...(activeItem.standardsVersion && { "X-Demo-Standards-Version": activeItem.standardsVersion }) } });
      const result = await response.json();
      if (paired) renderParallel(result, truth);
      else renderResult(result, truth);
      get("scene-state").textContent = !paired || (result.foldx.ok && result.comparison.ok) ? "已完成"
        : result.foldx.ok || result.comparison.ok ? "一项有结果" : "待重试";
    } catch (error) {
      if (["DEMO_REFERENCE_CHANGED", "DEMO_STANDARDS_CHANGED"].includes(error.code)) await refreshReference();
      if (error.code !== "DEMO_FOLDX_PENDING" && (error.status >= 500 || !error.status)) {
        counts["failure-count"]++;
        renderCounts();
      }
      get("scene-state").textContent = "待重试";
      report("可以重新识别或换一张现场照片。");
      throw error;
    }
  });
});
void connect();
