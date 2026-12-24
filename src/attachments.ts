/**
 * 工单附件面（pi-onedev#192 拆包后的**唯一入口**）。
 *
 * 实现按职责分居 `./attachments/`：
 *   - upload.ts   上传（#64，octet-stream 原始字节）
 *   - list.ts     回取清单（只扫 markdown 引用，覆盖范围显式声明）
 *   - download.ts 下载落盘（daemon 临时文件 → outputPath，sha256 证据链）
 *   - url.ts      URL 解析 / 路径白名单接线
 *   - types.ts    共享类型
 *
 * 保留本文件是为了让 30+ 处 `from "./attachments.js"` 一行都不用改（唯一出口，不是第二份实现）。
 */

export * from "./attachments/download.js";
export * from "./attachments/list.js";
export * from "./attachments/types.js";
export * from "./attachments/upload.js";
export * from "./attachments/url.js";
