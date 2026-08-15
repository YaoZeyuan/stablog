# Pandoc 对应源码与构建说明

- pandoc-wasm：1.1.0，归档 `source/pandoc-wasm-1.1.0.tar.gz`
- Pandoc：3.10，归档 `source/pandoc-3.10.tar.gz`
- 运行二进制：`node_modules/pandoc-wasm/src/pandoc.wasm`

SHA-256：

```text
B47C9DE52B5B45F103C2DAC6FEA52591AEAFE3DD6CAFED13331B67575233A2FF  pandoc.wasm
B90B7D2ADE9AC6897D4BFBE4E05E752DBB80220758EBE9A04C20D3144091332C  pandoc-wasm-1.1.0.tar.gz
FC82815542C29802D087C25E2C1421146030806B71255EC40FC0E828FE1DF877  pandoc-3.10.tar.gz
```

构建方式以两个源码归档内的 README、构建文件及 `pandoc-wasm/scripts/download-wasm.js` 为准。正式 staging 前运行 `pnpm validate:gpl-staging`，任何版本、许可、归档或哈希不一致都会阻止发行。
