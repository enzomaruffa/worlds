import { call } from "./http";

export const uploads = {
  put: (file: Blob, opts: { name?: string } = {}) => {
    const name = opts.name ?? (file instanceof File ? file.name : "");
    return call("POST", `/api/v1/uploads${name ? `?name=${encodeURIComponent(name)}` : ""}`, file);
  },
  list: () => call("GET", "/api/v1/uploads"),
  delete: (name: string) => call("DELETE", `/api/v1/uploads/${encodeURIComponent(name)}`),
};
