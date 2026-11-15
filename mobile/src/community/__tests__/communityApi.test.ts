import { readFileSync } from 'node:fs';

const read = (name: string): string => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

describe('community moderation client', () => {
  it('has a remove-reactions call that posts to the dedicated moderation route', () => {
    expect(/removeReactions: \(profileId: string, reason: string\) => api\.request<\{ removed: number \}>\('POST', `\$\{BASE\}\/moderation\/reactions\/remove`, \{ profileId, reason \}\)/.test(read('communityApi.ts'))).toBe(true);
  });

  it('offers the action to moderators on the report card', () => {
    const screen = read('CommunityScreen.tsx');
    expect(screen).toContain('Снять реакции автора');
    expect(screen).toContain('community.removeReactions(');
  });
});
