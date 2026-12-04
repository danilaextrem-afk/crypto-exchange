/** The web preview has no biometrics: the app lock is not offered there (it is not offered on the website either). */
export enum SecurityLevel { NONE = 0, SECRET = 1, BIOMETRIC_WEAK = 2, BIOMETRIC_STRONG = 3 }
export async function hasHardwareAsync(): Promise<boolean> { return false; }
export async function isEnrolledAsync(): Promise<boolean> { return false; }
export async function supportedAuthenticationTypesAsync(): Promise<number[]> { return []; }
export async function getEnrolledLevelAsync(): Promise<SecurityLevel> { return SecurityLevel.NONE; }
export async function authenticateAsync(): Promise<{ success: boolean }> { return { success: false }; }
