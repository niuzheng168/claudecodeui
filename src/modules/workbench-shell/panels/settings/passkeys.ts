import type { PortalApiClient } from '@/modules/workbench-shell/api/portalApi';

/** Adding a passkey (WebAuthn) on this device. The Portal writes every binary value as base64url. */

const toBytes = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));

const toText = (buffer: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

type PasskeyOptions = {
  token: string;
  publicKey: Omit<PublicKeyCredentialCreationOptions, 'challenge' | 'user' | 'excludeCredentials'> & {
    challenge: string;
    user: { id: string; name: string; displayName: string };
    excludeCredentials: Array<{ type: 'public-key'; id: string }>;
  };
};

export function passkeysSupported(): boolean {
  return Boolean(window.PublicKeyCredential);
}

async function createCredential(publicKey: PasskeyOptions['publicKey']): Promise<PublicKeyCredential> {
  try {
    const credential = await navigator.credentials.create({
      publicKey: {
        ...publicKey,
        challenge: toBytes(publicKey.challenge),
        user: { ...publicKey.user, id: toBytes(publicKey.user.id) },
        excludeCredentials: publicKey.excludeCredentials.map((item) => ({ ...item, id: toBytes(item.id) })),
      },
    });
    if (!credential) throw new Error('设备没有创建通行密钥，请重试。');
    return credential as PublicKeyCredential;
  } catch (error) {
    const name = error instanceof Error || error instanceof DOMException ? error.name : '';
    if (name === 'NotAllowedError') throw new Error('已取消，或设备没有完成验证。');
    if (name === 'InvalidStateError') throw new Error('这个设备上已经有 Codey 的通行密钥。');
    if (name === 'SecurityError') {
      throw new Error(`当前浏览器不能在这个地址添加通行密钥，请改在 https://${publicKey.rp.id} 操作。`);
    }
    throw error;
  }
}

/** Creates a passkey on this device and registers it; answers the account's login security as it is now. */
export async function addPasskey(portalApi: PortalApiClient, name: string): Promise<Record<string, unknown>> {
  const { token, publicKey } = (await portalApi.settings.security.passkeyOptions()) as PasskeyOptions;
  const credential = await createCredential(publicKey);
  const response = credential.response as AuthenticatorAttestationResponse;
  return portalApi.settings.security.createPasskey({
    token,
    name,
    credential: {
      id: credential.id,
      type: credential.type,
      response: {
        clientDataJSON: toText(response.clientDataJSON),
        attestationObject: toText(response.attestationObject),
        transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
      },
    },
  });
}
