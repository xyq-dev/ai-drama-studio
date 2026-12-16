// Retain a clear failure for older runbooks without opening a connection to a retired provider.
console.error("ComfyUI 直连渠道已停用，未发起连接检测。");
process.exitCode = 1;
