import * as path from "node:path";
import type { OAuthLoginController } from "@oh-my-pi/pi-ai";
import { getOAuthCredentialProvider, getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth/index";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { captureBrowserSession } from "@oh-my-pi/pi-coding-agent/utils/browser-session";
import { productAgentDir, productAuthDbPath } from "../config/paths";
import { ModelLoginBrokerError } from "./login-required";

export type ModelLoginCallbacks = OAuthLoginController & { onStored?(): void };

export function loginProviders() {
	return getOAuthProviders()
		.filter(provider => provider.available)
		.map(({ id, name }) => ({ id, name }));
}

/** The OMP flow owns provider authorization, callback validation and credential storage. */
export async function loginModel(home: string, provider: string, callbacks: ModelLoginCallbacks): Promise<void> {
	if (!loginProviders().some(choice => choice.id === provider)) throw new Error("这个模型供应商当前无法登录。");
	const agentDir = productAgentDir(home);
	const auth = await discoverAuthStorage(agentDir, {
		localDbPath: productAuthDbPath(home),
		authStorageOptions: { allowEnvFallback: false },
	});
	try {
		if (auth.sourceLabel?.startsWith("broker ")) throw new ModelLoginBrokerError();
		callbacks.signal?.throwIfAborted();
		const identity = await auth.oauth.login(provider, {
			...callbacks,
			onBrowserSession: captureBrowserSession,
			// Some OMP adapters do not mark API-key or fallback-code prompts as secret.
			onPrompt: prompt => callbacks.onPrompt({ ...prompt, secret: prompt.secret ?? true }),
		});
		if (!identity) throw new Error("没有保存登录凭据。");
		callbacks.onStored?.();
		const registry = new ModelRegistry(auth, path.join(agentDir, "models.yml"));
		await registry.refreshProvider(getOAuthCredentialProvider(provider), "online");
	} finally {
		auth.close();
	}
}
