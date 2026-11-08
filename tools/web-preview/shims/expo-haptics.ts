// Browser preview: no haptic engine. The app calls these on press; here they do nothing.
export const ImpactFeedbackStyle = { Light: 'light', Medium: 'medium', Heavy: 'heavy' } as const;
export async function impactAsync(): Promise<void> {}
