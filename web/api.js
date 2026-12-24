// Talking to the server.

// The server's reason for refusing, which is a sentence rather than a code.
async function failure(response) {
  let message = `${response.status} ${response.statusText}`;
  try {
    const data = await response.json();
    if (data.error) message = data.error;
  } catch {
    // keep the status line
  }
  return new Error(message);
}

async function request(method, path, body, headers = {}) {
  const response = await fetch(path, {
    method,
    headers: body === undefined || body instanceof ArrayBuffer || body instanceof Uint8Array ? headers : { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : body instanceof ArrayBuffer || body instanceof Uint8Array ? body : JSON.stringify(body),
  });
  if (!response.ok) throw await failure(response);
  const type = response.headers.get("Content-Type") || "";
  if (type.includes("json")) return response.json();
  if (type.includes("octet-stream")) return response.arrayBuffer();
  return response.text();
}

// A file from the server as one Blob, telling how far it has come.
async function download(path, onProgress) {
  const response = await fetch(path);
  if (!response.ok) throw await failure(response);
  const total = Number(response.headers.get("Content-Length")) || 0;
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (onProgress) onProgress(total ? received / total : 0);
  }
  return new Blob(chunks);
}

// A file sent as it is, with the server's answer or its reason for refusing.
function upload(path, file, onProgress, onSent) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (event) => onProgress && event.lengthComputable && onProgress(event.loaded / event.total);
    xhr.upload.onload = () => onSent && onSent();
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status < 300 && data) resolve(data);
      else reject(new Error((data && data.error) || `The server answered ${xhr.status}.`));
    };
    xhr.onerror = () => reject(new Error("The upload failed."));
    xhr.send(file);
  });
}

export const api = {
  status: () => request("GET", "/api/status"),
  meta: () => request("GET", "/api/meta"),
  machines: () => request("GET", "/api/machines"),
  saveMachines: (list) => request("PUT", "/api/machines", list),
  checkMachines: (list) => request("POST", "/api/machines/check", list),
  tools: () => request("GET", "/api/tools"),
  saveTools: (list) => request("PUT", "/api/tools", list),
  checkTools: (list) => request("POST", "/api/tools/check", list),
  toolShapes: () => request("GET", "/api/tools/shapes"),
  projects: () => request("GET", "/api/projects"),
  project: (id) => request("GET", `/api/projects/${id}`),
  createProject: (fields) => request("POST", "/api/projects", fields),
  saveProject: (project) => request("PUT", `/api/projects/${project.id}`, project),
  deleteProject: (id) => request("DELETE", `/api/projects/${id}`),
  // The project as one file, to save it on the computer this browser is on.
  exportProject: (id, onProgress) => download(`/api/projects/${id}/file`, onProgress),
  // A project file opened on the server as a new project.
  importProject: (file, onProgress, onSent) => upload("/api/projects/import", file, onProgress, onSent),
  uploadModel(id, file, placement, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/projects/${id}/model`);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
      xhr.setRequestHeader("X-Placement", JSON.stringify(placement));
      xhr.upload.onprogress = (event) => onProgress && event.lengthComputable && onProgress(event.loaded / event.total);
      xhr.onload = () => (xhr.status < 300 ? resolve(JSON.parse(xhr.responseText)) : reject(new Error(xhr.responseText)));
      xhr.onerror = () => reject(new Error("The upload failed."));
      xhr.send(file);
    });
  },
  uploadModel(id, file, placement, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/projects/${id}/model`);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
      xhr.setRequestHeader("X-Placement", JSON.stringify(placement));
      xhr.upload.onprogress = (event) => onProgress && event.lengthComputable && onProgress(event.loaded / event.total);
      xhr.onload = () => (xhr.status < 300 ? resolve(JSON.parse(xhr.responseText)) : reject(new Error(xhr.responseText)));
      xhr.onerror = () => reject(new Error("The upload failed."));
      xhr.send(file);
    });
  },
  model: (id) => request("GET", `/api/projects/${id}/model`),
  place: (id, placement) => request("POST", `/api/projects/${id}/place`, placement),
  setup: (id) => request("GET", `/api/projects/${id}/setup`),
  path: (id, index) => request("GET", `/api/projects/${id}/operations/${index}/path`),
  // The stock as cells as the operation left it: { nx ny nz x0 y0 z0 h, cells in base64 }.
  solid: (id, index) => request("GET", `/api/projects/${id}/operations/${index}/solid`),
  gcode: (id, index) => request("GET", `/api/projects/${id}/operations/${index}/gcode`),
  program: (id) => request("GET", `/api/projects/${id}/program`),
  generate: (id, index, onward = false) => request("POST", `/api/projects/${id}/generate`, { index, onward }),
  post: (id) => request("POST", `/api/projects/${id}/post`, {}),
  // Without an index, every operation.
  clear: (id, index) => request("POST", `/api/projects/${id}/clear`, { index }),
  job: (id) => request("GET", `/api/jobs/${id}`),
  jobs: () => request("GET", "/api/jobs"),
};

// Resolves when the job ends; onTick sees progress.
export function waitForJob(id, onTick) {
  return new Promise((resolve, reject) => {
    const poll = async () => {
      try {
        const job = await api.job(id);
        if (onTick) onTick(job);
        if (job.state === "done" || job.state === "cancelled") resolve(job);
        else if (job.state === "error") reject(new Error(job.error || "The job failed."));
        else setTimeout(poll, 200);
      } catch (error) {
        reject(error);
      }
    };
    poll();
  });
}
