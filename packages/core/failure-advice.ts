/** Stable recovery instructions derived from typed errors, never from upstream text. */
export function failureAdvice(
  code: string,
  reason?: string,
  context?: { backendCompleted?: boolean; clientContentExposed?: boolean },
) {
  if (
    reason === "workbuddy_runtime_dormant" ||
    code === "workbuddy_runtime_dormant"
  )
    return {
      action: "check_workbuddy_initialization",
      message:
        "WorkBuddy 已打开，但后台连接尚未就绪；无需修改模型映射或重新登录。当前接入尚不能自动初始化此服务，连接恢复后再提交请求。",
    };
  if (
    reason?.startsWith("workbuddy_init") ||
    code === "workbuddy_initialization_failed"
  )
    return {
      action: "check_workbuddy_initialization",
      message: "WorkBuddy 初始化失败，请在模型管理中刷新目录并查看失败步骤。",
    };
  if (reason === "codex_unavailable")
    return {
      action: "open_client",
      message:
        "请检查 Cortex 渠道管理中的 Codex 可执行文件路径，确认当前用户能运行 codex --version。",
    };
  if (reason === "login_required")
    return {
      action: "sign_in",
      message: "请先登录对应的本机客户端，再提交尚未发送的请求。",
    };
  if (reason === "trae_direct_unauthorized")
    return {
      action: "authorize_trae_direct",
      message:
        "Trae 直连尚未授权：在 .env 设置 CORTEX_TRAE_DIRECT=1 并重启 Cortex，或在渠道管理点击一键授权。",
    };
  if (
    reason === "trae_direct_login_required" ||
    reason === "trae_direct_device_missing"
  )
    return {
      action: "sign_in",
      message: "请先在 Trae CN 客户端完成登录并保持登录态，再重试直连请求。",
    };
  if (reason === "trae_direct_catalog_unavailable")
    return {
      action: "open_client",
      message:
        "请打开并登录 Trae CN 客户端刷新模型列表，然后在渠道管理重新扫描或刷新目录。",
    };
  if (reason === "trae_direct_access_rejected")
    return {
      action: "use_cli_route",
      message:
        "Trae 直连端点拒绝了本账号的 llm_utils_chat 请求；请改用官方 CLI 路由（trae-client）或稍后重试。",
    };
  if (reason === "catalog_incompatible")
    return {
      action: "check_compatibility",
      message:
        "客户端目录结构无法识别，请先重新检查版本与兼容性，避免反复提交模型请求。",
    };
  if (
    [
      "codex_usage_limit_exceeded",
      "codex_session_budget_exceeded",
      "codex_rate_limit_exceeded",
      "trae_usage_limit_exceeded",
      "trae_session_budget_exceeded",
      "trae_rate_limit_exceeded",
    ].includes(reason ?? "")
  )
    return {
      action: "check_client_quota",
      message:
        "上游客户端报告用量或速率限制，请查看官方客户端的模型与额度状态；不会自动切换模型或重复提交本轮请求。",
    };
  if (code === "backend_not_ready")
    return {
      action: "open_client",
      message: "请检查本机客户端或 CLI 的安装路径、登录状态和连接。",
    };
  if (reason === "model_missing_from_catalog" || code === "model_unavailable")
    return {
      action: "refresh_models",
      message: "刷新模型目录并检查公开 ID 与真实模型映射。",
    };
  if (reason === "catalog_image_unsupported")
    return {
      action: "choose_image_model",
      message: "选择当前客户端目录声明支持图片的模型，或移除图片。",
    };
  if (
    reason === "catalog_effort_unsupported" ||
    code.startsWith("unsupported_")
  )
    return {
      action: "adjust_parameters",
      message: "检查该模型支持的输入和参数，再提交请求。",
    };
  if (code === "request_too_large")
    return {
      action: "reduce_input",
      message: "按错误给出的本地限制减少图片或附件；不要按模型上下文不足处理。",
    };
  if (
    [
      "upstream_too_large",
      "downstream_too_large",
      "downstream_timeout",
    ].includes(code)
  )
    return {
      action: "inspect_proxy_limits",
      message:
        "这是代理本机容量或客户端接收保护，不等于模型上下文不足。本轮可能已调用模型；检查已收到的结果和对应保护值，不自动重放工具或请求。",
    };
  if (["codex_cleanup_failed", "trae_cleanup_failed"].includes(code))
    return {
      action: "wait_for_executor_cleanup",
      message:
        "执行器尚未确认退出，容量已隔离保留；等待清理完成，不自动重放本轮请求。",
    };
  if (code === "tool_conflict")
    return {
      action: reason === "in_progress" ? "wait" : "new_message",
      message:
        reason === "in_progress"
          ? "等待原请求结束，避免并发提交同一工具结果。"
          : "停止重试原工具轮次，基于已有结果发送新消息继续；不要重复已完成的操作。",
    };
  if (code === "doubao_execution_disabled")
    return {
      action: "authorize_doubao_execution",
      message:
        "豆包 CLI 文本执行尚未授权：请在管理台「渠道管理 → 客户端」点击「一键授权」，或确认安全条件后设置 CORTEX_DOUBAO_EXECUTION=1 启用。",
    };
  if (code === "doubao_image_disabled")
    return {
      action: "check_doubao_image_isolation",
      message:
        "豆包 CLI 识图批处理默认关闭（待单独验证受限只读方案）。确认隔离条件后设置 CORTEX_DOUBAO_IMAGE=1 启用。",
    };
  if (code === "doubao_native_tool_blocked")
    return {
      action: "inspect_security_abort",
      message:
        "检测到豆包 CLI 尝试执行或请求未授权本机工具，已同步中止本轮且未自动切换其他渠道。",
    };
  if (code === "doubao_image_unseen")
    return {
      action: "retry_image_input",
      message:
        "豆包 CLI 无法读取或识别所提供的图片（返回 UNSEEN），请检查图片格式与模型能力。",
    };
  if (
    code === "upstream_timeout" ||
    ["codex_disconnected", "trae_disconnected", "doubao_disconnected"].includes(code)
  )
    return {
      action: "new_message",
      message:
        "本轮完成状态不确定，不自动重放。检查已收到的结果后发送新消息继续。",
    };
  if (code === "invalid_tool_response") {
    if (context?.backendCompleted && context.clientContentExposed === false)
      return {
        action: "retry_same_results",
        message:
          "模型已结束且未释放正文或工具调用；保留原始工具结果，由调用方手动重试。",
      };
    return {
      action: "new_message",
      message:
        "本轮已释放部分内容或结束状态不确定，不能原样重放；基于已有结果发送新消息继续。",
    };
  }
  if (["queue_full", "queue_timeout", "resource_limit"].includes(code))
    return {
      action: "wait",
      message: "稍后再提交；避免同时启动过多模型请求。",
    };
  if (code === "privacy_blocked") {
    if (reason === "privacy_value_too_large")
      return {
        action: "reduce_private_value",
        message:
          "隐私保护检测到超限字段并已阻断本次请求；请缩小对应类型的值后重试，不会明文放行。",
      };
    if (reason === "privacy_binary_attachment")
      return {
        action: "remove_attachment",
        message:
          "隐私保护无法扫描附件内容；请移除图片、文件、音频或视频附件后重试。",
      };
    if (reason === "privacy_signed_content")
      return {
        action: "start_new_session",
        message:
          "隐私保护检测到签名或不透明思考内容命中敏感数据，已阻断；请新建会话或关闭该签名续接后重试。",
      };
    if (
      reason === "privacy_secret_unscannable" ||
      reason === "privacy_tool_residual_ciphertext"
    )
      return {
        action: "simplify_request",
        message:
          "隐私保护无法安全遮盖凭据或工具参数中的残留密文，已阻断；请改用可安全脱敏的明文或简化参数后重试。",
      };
    return {
      action: "adjust_privacy_request",
      message:
        "隐私保护已阻断本次请求；请按错误原因处理后重试，不会放行明文。",
    };
  }
  return {
    action: "inspect_request",
    message: "按请求 ID 查看日志中的错误分类和对应客户端状态。",
  };
}
