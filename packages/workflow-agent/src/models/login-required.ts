/** Worker exit code reserved for an otherwise valid startup without a usable model. */
export const MODEL_LOGIN_REQUIRED_EXIT = 42;

export class ModelLoginRequiredError extends Error {
	constructor() {
		super("未配置可用模型。请运行 z9t login 或打开浏览器工作台登录供应商。--demo 可离线试用。");
	}
}

export class ModelLoginBrokerError extends Error {
	constructor() {
		super("这个配置使用 OMP 凭据代理。请在代理端登录供应商，再重新启动 z9t。");
	}
}
