import { translate } from './i18n'
const hints = (): Record<string, string> => ({
  MODEL_SAMPLE_MISMATCH: translate("返回内容与验证样例不符"),
  LOCAL_MODEL_REQUIRED: translate("此渠道仅接受本机回环地址。"),
  context_no_new_history: translate("没有新的可整理历史，现有摘要保持不变；未调用摘要模型。"),
  context_no_safe_group: translate("暂无可整理的完整历史组，现有摘要保持不变；未调用摘要模型。"),
  CONTEXT_NO_NEW_HISTORY: translate("没有新的可整理历史，现有摘要保持不变。"),
  CONTEXT_NO_SAFE_GROUP: translate("暂无可整理的安全完整历史组，原记录保留。"),
  context_organized: translate("上下文整理完成。原记录保留，未继续业务任务。"),
  CONTEXT_MINIMUM_TOO_LARGE: translate("当前任务请求、固定输入或受保护的未完成请求超出容量。请查看诊断并分段读取；原记录保留。"),
  CONTEXT_DIAGNOSTIC_UNAVAILABLE: translate("本地上下文容量检查已停止，但拒绝诊断未能保存。已提交结果保留，请查询原操作；未自动重试或继续调用模型。"),
  CONTENT_CONTEXT_CAPACITY: translate("正文读取已核验，但完整后续请求无法装入配置容量，正文未交付。请显式减少 max_chars 或缩小字节/页范围；未自动改设置或截短成功结果。"),
  CONTENT_REQUIREMENT_UNAVAILABLE: translate("找不到这条消息对应的未交付内容。请指明原请求。"),
  CONTENT_ALREADY_PUBLISHED: translate("这项内容已经发布。请指明要修改或删除的正文。"),
  CONVERSATION_DEPENDENCY_UNAVAILABLE: translate("前序结果未能取得。请检查原请求，或重新说明要继续的内容。"),
  CONVERSATION_REFERENCE_INVALID: translate("没有找到明确对应的消息。请指明要继续的那一轮。"),
  CONTEXT_HISTORY_LIMIT: translate("未整理历史超过有界装载规模；原记录仍可分页读取，本次未丢弃历史继续。"),
  SUMMARY_TOO_LONG: translate("摘要或整理后的输入仍过大；最多一次纠正后停止，旧摘要与原记录保留。"),
  SUMMARY_INVALID_FORMAT: translate("摘要未返回严格结构，未安装候选；旧摘要与原记录保留。"),
  SUMMARY_SOURCE_INVALID: translate("摘要来源越界或缺失，未安装候选；不能把摘要当作事实或授权。"),
  SUMMARY_COVERAGE_MISMATCH: translate("候选覆盖范围与固定快照不一致，未安装。"),
  SUMMARY_SNAPSHOT_CHANGED: translate("整理期间有新消息或作答，候选已拒绝，旧摘要保留。"),
  SUMMARY_STORED_INVALID: translate("已保存摘要未通过重新校验；原记录保留，禁止使用不明摘要。"),
  OUTPUT_BUDGET_UNKNOWN: translate("该历史运行因旧版累计预算无法预留而停止。累计限制已移除，新运行可使用服务默认输出策略。"),
  RUN_BUDGET_EXCEEDED: translate("该历史运行因旧版累计配额不足而停止。累计限制已移除，已提交结果保留。"),
  RUN_WALL_LIMIT: translate("该历史运行因旧版累计时间上限而停止。累计限制已移除，已提交结果保留。"),
  SETTINGS_READ_FAILED: translate("设置或凭据文件无法读取、格式损坏或写锁未释放。未读取旧凭据、未覆盖原文件；修复后重新启动并核对。"),
  SETTINGS_WRITE_FAILED: translate("设置保存未完成，已停止继续写入。请重启核对文件中的实际配置；不自动重试。"),
  SETTINGS_CONFLICT: translate("文件已被另一窗口或外部修改。未覆盖；重启后核对再操作。"),
  SETTINGS_BUSY: translate("另一设置写入正在进行或遗留写锁尚未处理。不会抢占锁或自动覆盖。"),
  SETTINGS_RESULT_UNKNOWN: translate("设置写入结果未知，磁盘可能已更新。已停止后续写入；重启核对，勿假定已删除凭据。"),
  CACHE_CLEAR_FAILED: translate("浏览器缓存清理失败；未删除设置、凭据或业务资源。"),
  SECURE_STORAGE_UNAVAILABLE: translate("系统安全存储不可用。不会明文降级或自动改为仅内存保存；Linux 需要 Secret Service 或 KWallet，禁止 basic_text。可由你明确选择仅内存模式。"),
  SECURE_STORAGE_READ_FAILED: translate("安全连接文件无法读取或解密。原文件未覆盖；角色保持关闭，请检查系统密钥环和访问权限。"),
  SECURE_STORAGE_WRITE_FAILED: translate("安全保存失败，旧配置保留；不要假定已记住新连接。检查系统密钥环和磁盘权限。"),
  SECURE_STORAGE_RESULT_UNKNOWN: translate("系统安全保存超时，结果未知。已停止后续持久化操作，不自动重试；请处理系统授权后重启，核对实际恢复的配置。"),
  CREDENTIAL_REQUIRED: translate("请重新填写并保存渠道的 API Key。"),
  INVALID_SERVICE_URL: translate("服务地址无效。填写完整 HTTPS Base URL；仅本机回环可用 HTTP，不允许 URL 内凭据、查询参数或片段。"),
  MODEL_AUTHENTICATION: translate("认证失败。检查 API Key、账号权限及所填服务；不会自动换凭据。"),
  MODEL_UNAVAILABLE: translate("模型或接口不存在。核对 Base URL（通常包含 /v1）与精确模型标识。"),
  MODEL_INVALID_REQUEST: translate("服务拒绝请求参数或工具 schema。核对显式 Profile 与服务的 Chat Completions 支持，不会自动改参数重试。"),
  MODEL_CONTEXT_LENGTH_EXCEEDED: translate("服务明确拒绝上下文长度。安全压缩仍无法完成时停止，原记录及已提交结果保留。"),
  CONTEXT_RECOVERY_NO_PROGRESS: translate("压缩后输入未缩小，已停止续接，避免重复超容请求。原记录及已提交结果保留。"),
  MODEL_TOOL_NO_PROGRESS: translate("模型未能修正工具格式。本次执行已结束，已完成的成果保留，无需处理。"),
  HARNESS_TOOL_NO_PROGRESS: translate("模型未能纠正工具调用，本次执行已停止。已发布的内容保留。"),
  HARNESS_EMPTY_ANSWER: translate("模型没有返回回复，也没有执行操作。"),
  LEARNING_DELIVERY_PLAN_REQUIRED: translate("模型未提交交付计划。本次未发布正文，也未显示草稿。"),
  LEARNING_DELIVERY_PLAN_INVALID: translate("交付计划未通过校验，本次未开始生成正文。"),
  LEARNING_RETRY_ALREADY_PUBLISHED: translate("原任务已有页面发布。请指明要补做的页面。"),
  LEARNING_RETRY_IN_PROGRESS: translate("原任务仍在执行。请查看原任务的状态。"),
  LEARNING_RETRY_UNRESOLVED: translate("原任务的发布结果待核对，请先检查原任务。"),
  LEARNING_RETRY_UNAVAILABLE: translate("没有可沿用的发布计划。请说明要重做的内容。"),
  LEARNING_PUBLICATION_TOOL_REQUIRED: translate("模型把正文当成了聊天答复。未发布的正文没有显示在对话里。"),
  LEARNING_EDIT_RECEIPT_REQUIRED: translate("这次修改没有正式提交，原文仍可查看。"),
  LEARNING_MATH_INVALID: translate("模型未能修正公式语法。含有该公式的页面未发布，已发布的页面保留。"),
  LEARNING_PAGE_SOURCE_SELECTION: translate("模型未能为待发布页面选定有效的材料片段。该页面未发布。"),
  LEARNING_PAGE_SOURCE_MISSING: translate("待发布页面缺少指定材料的有效引用。该页面未发布。"),
  LEARNING_SOURCE_UNAVAILABLE: translate("模型引用的材料片段无法核验。该页面未发布。"),
  MODEL_TOOL_REPLAY_LIMIT: translate("无法安全区分新操作与先前操作。本次执行已停止，已有成果保留，未重放操作。"),
  INVALID_WORKER_RESULT: translate("模型未能提交有效结果。相关交付未完成，已完成的成果保留，无需处理。"),
  INVALID_PRESENTATION_PLAN: translate("排版结果未通过检查。相关内容未发布，已发布的成果保留，无需处理。"),
  INVALID_COLLATOR_FEEDBACK: translate("排版反馈未通过检查。相关交付未完成，已发布的成果保留，无需处理。"),
  APPROVAL_EVALUATION_FORMAT_FAILED: translate("模型未能提交有效评估。相关操作未执行，已有成果保留，无需处理。"),
  MODEL_FORMAT_UNRESOLVED: translate("本次请求未完成。已交付的成果保留，无需处理。"),
  MODEL_PROVIDER_SERVER_ERROR: translate("上游服务异常结束。已保留收到的用量；未派发残缺工具，不自动重试。"),
  MODEL_PROVIDER_ERROR: translate("上游服务返回错误。已保留收到的用量；未派发残缺工具，不自动重试。"),
  MODEL_NETWORK_ERROR: translate("连接失败。检查网络、TLS 证书及服务地址；不要关闭 TLS 校验。"),
  MODEL_TIMEOUT: translate("请求超时。检查服务和网络后可手动重试。"),
  MODEL_CANCELLED: translate("请求已取消。服务仍可能计费。"),
  MODEL_OPERATION_NOT_FOUND: translate("网络操作已结束或不存在；本地验证保存可能正在完成，不能撤销已提交结果。请等待原操作返回并重新查询状态，不自动重发。"),
  MODEL_TEMPORARY_ERROR: translate("服务繁忙、限流或暂时故障。检查账号配额，稍后由你决定是否重新测试。"),
  CONTEXT_BUDGET_EXCEEDED: translate("当前上下文无法安全压缩到模型可用容量内。请减少引用，或切换到上下文窗口更大的模型。"),
  SKILL_CONTEXT_INSUFFICIENT: translate('当前模型的上下文无法容纳所选技能和请求。请减少引用、拆分任务或切换模型。'),
  SKILL_RESTORE_BLOCKED: translate('原技能版本已不可用，请重新选择技能并发起新请求。'),
  MAIN_CAPABILITY_TEST_FAILED: translate("主模型未按约定返回完整工具调用和后续文本。该角色保持关闭；核对工具调用支持。"),
  ROLE_FORMAT_TEST_FAILED: translate("审批样例未返回约定 JSON。角色保持关闭，不从说明文字中提取或修复。"),
  MODEL_INCOMPLETE: translate("流式输出未完整结束。旧记录未区分终止原因；未执行残缺工具。"),
  MODEL_OUTPUT_TOKEN_LIMIT: translate("服务报告达到生成 token 上限。未执行残缺工具；请核对服务的实际输出上限。"),
  MODEL_OUTPUT_LIMIT_REQUIRED: translate("服务要求显式设置单次输出上限。请按该服务的模型容量填写后重试。"),
  MODEL_STREAM_MISSING_DONE: translate("响应流结束时缺少完整的 [DONE]。未执行工具；请检查模型服务或代理。"),
  MODEL_STREAM_INVALID_FINISH: translate("服务未返回有效的结束状态，或结束状态与工具数据不一致。未执行工具。"),
  MODEL_REFUSAL: translate("服务拒绝生成或拦截了输出。未执行残缺工具。"),
  UNSUPPORTED_BUNDLE: translate("生成的内容含有不支持的结构或行为。请查看执行记录中的具体校验原因。"),
  MODEL_CATALOG_LIMIT: translate("模型目录超过当前有界上限。未截断为完整列表；可手动填写精确模型标识。"),
  INCOMPATIBLE_RESPONSE: translate("模型列表响应结构不支持。可按服务文档手动填写精确标识。"),
  UNKNOWN_RESULT: translate("宿主响应超时，结果未知。先重新查询配置状态，不要自动重发。"),
  CONNECTION_LOST: translate("运行时已断开，结果可能未知。重新查询配置，不要自动重发。")
})
export function formatDeliveryNotice(request?: { code?: string | null; format_blocked?: boolean; missing_requirement_ids?: readonly string[] }): string | undefined {
  if (request?.code === 'MODEL_FORMAT_UNRESOLVED') return hints().MODEL_FORMAT_UNRESOLVED
  if (!request?.format_blocked) return
  const missing = [...new Set(request.missing_requirement_ids?.map(id => id === 'answer' ? translate("答复") : id === 'content' ? translate("内容发布") : translate("必要交付项")))]
  return translate("{0}已交付的成果保留，无需处理。", missing?.length ? translate("未交付：{0}。", missing.join('、')) : translate("部分交付未完成。"))
}
export function modelErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const code = message.replace(/^Error: /, '').split(':')[0]!
  if (hints()[code]) return `${code} · ${hints()[code]}`
  if (/^(INCOMPATIBLE_|INVALID_(STREAM|TOOL|USAGE)|UNEXPECTED_TOOL|MODEL_(OUTPUT|FRAME|STREAM))/.test(code)) return translate("{0} · 服务返回与当前协议不兼容或超过限额；保持关闭，不执行残缺工具，不显示原始服务正文。", code)
  return message
}

export function harnessBlockedNotice(code: string | null | undefined): string | undefined {
  return code && (['HARNESS_TOOL_NO_PROGRESS', 'HARNESS_EMPTY_ANSWER', 'LEARNING_PUBLICATION_TOOL_REQUIRED', 'LEARNING_EDIT_RECEIPT_REQUIRED', 'LEARNING_MATH_INVALID', 'LEARNING_PAGE_SOURCE_SELECTION', 'LEARNING_PAGE_SOURCE_MISSING', 'LEARNING_SOURCE_UNAVAILABLE'].includes(code) || /^LEARNING_(?:DELIVERY_PLAN|RETRY)_/.test(code))
    ? hints()[code] : undefined
}
