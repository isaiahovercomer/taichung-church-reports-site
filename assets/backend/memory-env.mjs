// 記憶體版後端環境：提供 apps-script/core.js 需要的 env（Properties／Cache／Lock／寄信／Drive＋試算表）。
// Node 的 mock server 與瀏覽器示範模式（?demo=1）共用；不 import 任何套件。
// 正式環境的對應實作在 apps-script/Code.gs（Google Drive／Sheets／MailApp…）。

function randomHexDefault(nBytes) {
  const a = new Uint8Array(nBytes);
  globalThis.crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

function emptyState() {
  return { props: {}, cache: {}, actions: {}, materials: {}, files: {}, outputs: {}, uploads: {}, docs: {} };
}

/**
 * 假 AI（mock server、示範模式、測試用）：不連網、結果固定，方便檢查流程。
 * 轉錄結果故意含錯字「招會」，用來驗證替換規則與 AI 修正。
 */
export function createFakeAi() {
  const calls = [];
  return {
    fake: true,
    calls,
    transcribe(o) {
      calls.push({ kind: 'transcribe', model: o.model, prompt: o.prompt, bytes: Math.floor((o.base64.length * 3) / 4), index: o.segmentIndex });
      return { text: `第${o.segmentIndex + 1}段：今天在招會的福音行動，弟兄姊妹一同出去傳揚福音` };
    },
    chat(o) {
      calls.push({ kind: 'chat', task: o.task, model: o.model, chars: o.user.length });
      if (o.task === 'summarize') {
        const n = (o.user.match(/第\d+段/g) || []).length;
        return `## 行動概要\n- 共 ${n} 段錄音內容\n## 重點\n- 弟兄姊妹一同出去傳揚福音\n- 在招會的福音行動中有新人得救`;
      }
      // 修正：加上句號（替換規則由後端再套用一次）
      return o.user
        .split('\n')
        .map((l) => (l && !/[。！？]$/.test(l) ? `${l}。` : l))
        .join('\n');
    },
  };
}

/**
 * opts: {
 *   state?        先前 exportState() 的結果（mock 的 JSON 檔）
 *   now?          () => 毫秒（測試可注入假時鐘）
 *   randomHex?    (n) => hex
 *   sendMail?     (to, subject, body) => void
 *   deployer?     部署者 email（模擬 Session.getEffectiveUser）
 *   limits?       覆寫 core 的限制（只給 mock／測試用）
 *   uploadUrl?    (sid) => 影片分段上傳網址
 *   onChange?     () => void（狀態改變時通知，mock 用來寫檔）
 * }
 */
export function createMemoryEnv(opts = {}) {
  const state = opts.state ? structuredClone(opts.state) : emptyState();
  for (const [k, v] of Object.entries(emptyState())) if (!state[k]) state[k] = v;
  const now = opts.now || (() => Date.now());
  const randomHex = opts.randomHex || randomHexDefault;
  const changed = () => opts.onChange && opts.onChange();
  const newFileId = () => `f${randomHex(12)}`;

  const store = {
    listActions: () => Object.values(state.actions).map((a) => structuredClone(a)),
    getAction: (id) => (state.actions[id] ? structuredClone(state.actions[id]) : null),
    createAction(a) {
      // 對應 Code.gs：在「行動報導」資料夾下建子資料夾＋試算表（素材／產出紀錄／_settings）
      state.actions[a.id] = structuredClone({ ...a, folderId: `folder-${a.id}`, sheetId: `sheet-${a.id}` });
      state.materials[a.id] = {};
      state.files[a.id] = {};
      state.outputs[a.id] = [];
      changed();
    },
    updateAction(a) {
      const old = state.actions[a.id];
      state.actions[a.id] = structuredClone({ ...a, folderId: old.folderId, sheetId: old.sheetId });
      changed();
    },
    deleteAction(id) {
      delete state.actions[id];
      delete state.materials[id];
      delete state.files[id];
      delete state.outputs[id];
      delete state.docs[id];
      changed();
    },
    listMaterials: (aid) => Object.values(state.materials[aid] || {}).map((m) => structuredClone(m)),
    getMaterial: (aid, id) => (state.materials[aid]?.[id] ? structuredClone(state.materials[aid][id]) : null),
    putMaterial(aid, m) {
      state.materials[aid][m.id] = structuredClone(m);
      changed();
    },
    deleteMaterial(aid, id) {
      delete state.materials[aid][id];
      changed();
    },
    saveFile(aid, f) {
      const id = newFileId();
      state.files[aid][id] = { name: f.name, mime: f.mime, size: Math.floor((f.base64.length * 3) / 4) - (f.base64.match(/=*$/)[0].length), base64: f.base64, meta: f.meta };
      changed();
      return id;
    },
    saveTextFile(aid, f) {
      const id = newFileId();
      state.files[aid][id] = { name: f.name, mime: f.mime, size: new TextEncoder().encode(f.text).length, text: f.text, meta: f.meta };
      changed();
      return id;
    },
    getFile(aid, id, withData, opts) {
      const f = state.files[aid]?.[id];
      if (!f) return null;
      const out = { id, name: f.name, mime: f.mime, size: f.size, meta: structuredClone(f.meta || {}) };
      if (withData) out.base64 = f.base64 || '';
      // 正式環境的縮圖由 Drive 產生；記憶體版直接回原圖（thumb=false 讓前端知道不是縮圖）
      if (withData && opts && opts.thumb) out.thumb = false;
      return out;
    },
    // 設定文件（逐字稿規則、錄音紀錄…）：aid 為 null 時是全站
    getDoc: (aid, key) => {
      const d = state.docs[aid || '_global']?.[key];
      return d ? structuredClone(d) : null;
    },
    putDoc(aid, key, obj) {
      const k = aid || '_global';
      if (!state.docs[k]) state.docs[k] = {};
      state.docs[k][key] = structuredClone(obj);
      changed();
    },
    deleteDoc(aid, key) {
      if (state.docs[aid || '_global']) delete state.docs[aid || '_global'][key];
      changed();
    },
    listDocs: (aid, prefix) =>
      Object.entries(state.docs[aid || '_global'] || {})
        .filter(([k]) => k.startsWith(prefix))
        .map(([, v]) => structuredClone(v)),
    setFileMeta(aid, id, meta) {
      if (state.files[aid]?.[id]) state.files[aid][id].meta = structuredClone(meta);
      changed();
    },
    deleteFile(aid, id) {
      if (state.files[aid]) delete state.files[aid][id];
      changed();
    },
    createResumableUpload(aid, info) {
      const sid = randomHex(16);
      state.uploads[sid] = { aid, name: info.name, mime: info.mime, size: info.size, meta: info.meta, received: 0, origin: info.origin, createdAt: now() };
      changed();
      return { uploadUrl: opts.uploadUrl ? opts.uploadUrl(sid) : `demo-upload:${sid}` };
    },
    listOutputs: (aid) => structuredClone(state.outputs[aid] || []),
    addOutput(aid, rec) {
      if (!state.outputs[aid]) state.outputs[aid] = [];
      state.outputs[aid].push(structuredClone(rec));
      changed();
    },
    updateOutput(aid, rec) {
      const list = state.outputs[aid] || [];
      const i = list.findIndex((o) => o.id === rec.id);
      if (i >= 0) list[i] = structuredClone(rec);
      changed();
    },
    saveBinaryFile(aid, f) {
      return store.saveFile(aid, f);
    },
    readTextFile(fileId) {
      for (const files of Object.values(state.files)) {
        const f = files[fileId];
        if (!f) continue;
        if (f.text != null) return f.text;
        if (f.base64) {
          try {
            return new TextDecoder().decode(Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0)));
          } catch {
            return f.base64;
          }
        }
        return '';
      }
      return null;
    },
    findPublicOutput(publicId) {
      if (!publicId) return null;
      for (const [aid, list] of Object.entries(state.outputs)) {
        for (const rec of list || []) {
          if (rec.publicId === publicId && rec.published) return { actionId: aid, output: structuredClone(rec) };
        }
      }
      return null;
    },
  };

  const env = {
    now,
    randomHex,
    limits: opts.limits,
    props: {
      get: (k) => (Object.hasOwn(state.props, k) ? state.props[k] : null),
      set: (k, v) => {
        state.props[k] = String(v);
        changed();
      },
      del: (k) => {
        delete state.props[k];
        changed();
      },
      keys: () => Object.keys(state.props),
    },
    cache: {
      get(k) {
        const c = state.cache[k];
        if (!c) return null;
        if (c.x <= now()) {
          delete state.cache[k];
          return null;
        }
        return c.v;
      },
      put: (k, v, ttlSec) => {
        state.cache[k] = { v: String(v), x: now() + Math.min(21600, ttlSec) * 1000 };
      },
      del: (k) => {
        delete state.cache[k];
      },
    },
    withLock: (fn) => fn(),
    sendMail: (to, subject, body) => (opts.sendMail ? opts.sendMail(to, subject, body) : undefined),
    deployerEmail: () => opts.deployer || '',
    log: (msg) => (opts.log ? opts.log(msg) : undefined),
    // opts.ai === false：模擬「尚未設定 Claude API 金鑰」
    ai: opts.ai === false ? null : opts.ai || createFakeAi(),
    store,
  };

  /**
   * 模擬 Drive resumable upload 的一段 PUT。
   * 回傳 { done:false, received } 或 { done:true, file:{ id, name, mimeType, size } }；錯誤丟出 { status, message }。
   */
  function receiveUploadChunk(sid, start, endExclusive, total, byteLength) {
    const u = state.uploads[sid];
    if (!u) throw { status: 404, message: 'upload session not found' };
    if (total !== u.size || start !== u.received || endExclusive - start !== byteLength || endExclusive > total) {
      throw { status: 400, message: 'bad content-range' };
    }
    u.received = endExclusive;
    if (u.received < u.size) {
      changed();
      return { done: false, received: u.received };
    }
    const id = newFileId();
    // 影片位元組在 mock 中不保存，只記錄大小與中繼資料（實際 Drive 會保存檔案）
    state.files[u.aid][id] = { name: u.name, mime: u.mime, size: u.size, meta: u.meta };
    delete state.uploads[sid];
    changed();
    return { done: true, file: { id, name: u.name, mimeType: u.mime, size: String(u.size) } };
  }

  return {
    env,
    state,
    exportState: () => structuredClone(state),
    receiveUploadChunk,
  };
}
