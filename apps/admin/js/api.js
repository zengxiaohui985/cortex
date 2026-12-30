const SESSION = document.querySelector('meta[name="cortex-admin-session"]')?.content || "";

async function request(method, path, body) {
  const res = await fetch(`/admin/api${path}`, {
    method,
    headers: {
      "x-cortex-admin-session": SESSION,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: { message: text || `HTTP ${res.status}` } };
  }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `请求失败 (${res.status})`);
    err.code = data?.error?.code || "http_error";
    err.status = res.status;
    throw err;
  }
  return data;
}

export const apiGet = (path) => request("GET", path);
export const apiPost = (path, body) => request("POST", path, body ?? {});
export const apiPut = (path, body) => request("PUT", path, body ?? {});
export const apiDelete = (path) => request("DELETE", path);
