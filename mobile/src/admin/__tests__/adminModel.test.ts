import { eventLabel, eventTone, toggleRole, visibleTabs } from '../adminModel';

describe('admin panel model', () => {
  it('shows only the sections the role can use', () => {
    expect(visibleTabs(['overview.read', 'users.read', 'tickets.read', 'tickets.update'])).toEqual(['overview', 'users', 'tickets', 'flags']);
    expect(visibleTabs(['overview.read', 'users.read', 'community.moderate'])).toEqual(['overview', 'users', 'flags']);
    expect(visibleTabs(['overview.read', 'users.read', 'users.email', 'users.suspend', 'users.sessions', 'roles.manage', 'tickets.read', 'tickets.update', 'community.moderate', 'flags.manage', 'security.read'])).toEqual(['overview', 'users', 'tickets', 'flags', 'security']);
    expect(visibleTabs([])).toEqual([]);
  });

  it('names events in plain words and marks the ones that need attention', () => {
    expect(eventLabel('admin.user_suspended')).toBe('Аккаунт приостановлен');
    expect(eventLabel('something.new')).toBe('something.new');
    expect([eventTone('accounting.mismatch'), eventTone('auth.login_failed'), eventTone('auth.login')]).toEqual(['negative', 'warning', 'neutral']);
  });

  it('toggles roles', () => {
    expect(toggleRole(['support'], 'admin')).toEqual(['admin', 'support']);
    expect(toggleRole(['admin', 'support'], 'support')).toEqual(['admin']);
  });
});
