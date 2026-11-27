/**
 * Passkeys (WebAuthn): what the server sends and expects. Binary fields are base64url strings.
 * Kept apart from contracts.ts (an exact copy of the backend contracts); see docs/security/PASSKEYS.md.
 */

export interface PasskeyView {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
  readonly transports: readonly string[];
  readonly backupEligible: boolean;
  /** The signature counter went backwards (possible copy): the server no longer accepts it. */
  readonly blocked: boolean;
}

export interface PasskeyListView {
  readonly enabled: boolean;
  readonly passkeys: readonly PasskeyView[];
}

export interface CredentialDescriptorJson {
  readonly type: 'public-key';
  readonly id: string;
  readonly transports?: readonly string[];
}

export interface PasskeyCreationOptionsJson {
  readonly challenge: string;
  readonly rp: { readonly id: string; readonly name: string };
  readonly user: { readonly id: string; readonly name: string; readonly displayName: string };
  readonly pubKeyCredParams: ReadonlyArray<{ readonly type: 'public-key'; readonly alg: number }>;
  readonly timeout: number;
  readonly attestation: 'none';
  readonly authenticatorSelection: { readonly residentKey: 'required'; readonly requireResidentKey: boolean; readonly userVerification: 'required' | 'preferred' };
  readonly excludeCredentials: readonly CredentialDescriptorJson[];
}

export interface PasskeyRequestOptionsJson {
  readonly challenge: string;
  readonly rpId: string;
  readonly timeout: number;
  readonly userVerification: 'required' | 'preferred';
  readonly allowCredentials: readonly CredentialDescriptorJson[];
}

export interface PasskeyRegistrationJson {
  readonly id: string;
  readonly clientDataJSON: string;
  readonly attestationObject: string;
  readonly transports?: readonly string[];
}

export interface PasskeyAssertionJson {
  readonly id: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
  readonly userHandle?: string;
}
