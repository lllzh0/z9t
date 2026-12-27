/** Worker exit code reserved for an otherwise valid startup without a usable model. */
export const MODEL_LOGIN_REQUIRED_EXIT = 42;

export class ModelLoginRequiredError extends Error {
	constructor(readonly missingApiKeyEnv?: string) {
		super(
			missingApiKeyEnv
				? `缺少模型密钥环境变量 ${missingApiKeyEnv}。请设置后重启，或选择“管理自定义模型服务”（z9t connections）切换连接。`
				: "未配置可用模型。请运行 z9t login 或打开浏览器工作台登录供应商。--demo 可离线试用。",
		);
	}
}

export class ModelLoginBrokerError extends Error {
	constructor() {
		super("这个配置使用 OMP 凭据代理。请在代理端登录供应商，再重新启动 z9t。");
	}
}
