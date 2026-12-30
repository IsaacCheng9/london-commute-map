/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_NOMINATIM_URL?: string;
  readonly VITE_PMTILES_URL?: string;
  readonly VITE_SNAPSHOT_BASE_URL?: string;
  readonly VITE_TFL_STATUS_URL?: string;
  readonly VITE_WASM_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
