import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { ApiError, describeError } from '../api/client';
import { Button, EmptyState, ErrorState, LoadingState } from '../components';
import { useAuth } from '../auth/AuthProvider';
import { colors, radius, spacing, typography } from '../theme';
import { Banner, Card, Chip, Pill, SectionLabel, Tabs, TextField } from '../ui/kit';
import { readable, useLayout } from '../ui/layout';
import { community } from './communityApi';
import { applyReaction, initial, isModerator, MUTE_CHOICES, mergePage, REACTION_META, reactionA11y, REPORT_REASON_LABEL, REPORT_REASONS, reasonMessage, TARGET_LABEL, textState, timeAgo, untilLabel } from './communityModel';
import type { CommentView, CommunityMe, CommunityRules, MemberView, PostView, ProfileView, ReactionKind, ReactionSummary, ReportItem, ReportReason, ReportTarget } from './types';

/**
 * «Сообщество»: feed, composer, post with comments, profiles, reports, rules and the moderation queue.
 * All content is PLAIN TEXT: it is only ever rendered inside <Text>, never as markup. Every rule
 * (limits, mute, cooldown, roles) is enforced by the server; the screen just explains the answers.
 */
type Section = 'feed' | 'profile' | 'rules' | 'moderation';
type Detail = { kind: 'post'; id: string } | { kind: 'member'; id: string } | null;

function explain(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.isOffline) return 'Нет связи с сервером. Проверьте интернет и повторите.';
    return reasonMessage(error.details?.reason, error.details, Date.now()) ?? describeError(error);
  }
  return describeError(error);
}
const isOffline = (error: unknown): boolean => error instanceof ApiError && error.isOffline;

function Avatar({ name }: { name: string }) {
  return (
    <View style={styles.avatar} accessible={false}>
      <Text style={styles.avatarText}>{initial(name)}</Text>
    </View>
  );
}

function Author({ member, at, edited, onOpen }: { member: MemberView; at: number; edited: boolean; onOpen: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Профиль: ${member.displayName}`} onPress={onOpen} style={styles.authorRow}>
      <Avatar name={member.displayName} />
      <View style={styles.flex}>
        <Text style={[typography.bodyStrong, styles.text]} numberOfLines={1}>{member.displayName}</Text>
        <Text style={[typography.caption, styles.muted]}>{timeAgo(at, Date.now())}{edited ? ' · изменено' : ''}</Text>
      </View>
      {member.staff ? <Pill label="Команда" tone="accent" /> : null}
    </Pressable>
  );
}

/**
 * Reaction buttons with counts. A tap updates the screen at once (optimistic) and is sent as an explicit
 * on/off state; on an error the previous numbers come back and the reason is shown. Only the newest answer wins.
 */
function ReactionBar({ initialSummary, send }: { initialSummary: ReactionSummary; send: (kind: ReactionKind, active: boolean) => Promise<ReactionSummary> }) {
  const [summary, setSummary] = useState(initialSummary);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const toggle = (kind: ReactionKind) => {
    const before = summary;
    const next = applyReaction(before, kind, !before.mine.includes(kind));
    const mine = ++seq.current;
    setError(null);
    setSummary(next);
    send(kind, next.mine.includes(kind)).then(
      (server) => { if (seq.current === mine) setSummary(server); },
      (e: unknown) => { if (seq.current === mine) { setSummary(before); setError(explain(e)); } },
    );
  };
  return (
    <View style={styles.gap}>
      <View style={styles.wrap} accessibilityRole="toolbar" accessibilityLabel="Реакции">
        {REACTION_META.map((m) => {
          const selected = summary.mine.includes(m.kind);
          const count = summary.counts[m.kind];
          return (
            <Pressable key={m.kind} accessibilityRole="button" accessibilityLabel={reactionA11y(m.label, count, selected)} accessibilityState={{ selected }} onPress={() => toggle(m.kind)} style={[styles.reaction, selected && styles.reactionOn]}>
              <Text style={[typography.caption, selected ? styles.reactionTextOn : styles.muted]}>{count > 0 ? `${m.label} · ${count}` : m.label}</Text>
            </Pressable>
          );
        })}
      </View>
      {error !== null ? <Text accessibilityLiveRegion="polite" style={[typography.caption, styles.errorText]}>{error}</Text> : null}
    </View>
  );
}

function Rules({ compact = false }: { compact?: boolean }) {
  const [rules, setRules] = useState<CommunityRules | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    community.rules().then(setRules, (e: unknown) => setError(explain(e)));
  }, []);
  return (
    <Card style={styles.gap}>
      <Text style={[typography.heading, styles.text]}>Правила сообщества</Text>
      {rules === null ? <Text style={[typography.caption, styles.muted]}>{error ?? 'Загружаем…'}</Text> : null}
      {(rules?.rules ?? []).slice(0, compact ? 3 : undefined).map((rule, index) => (
        <Text key={index} style={[typography.body, styles.text]}>{`${index + 1}. ${rule}`}</Text>
      ))}
      <Text style={[typography.caption, styles.muted]}>Никаких обещаний прибыли, продажи сигналов и зазывания. Игровых рейтингов и призов за сделки здесь нет.</Text>
    </Card>
  );
}

function ReportDialog({ target, targetId, onClose }: { target: ReportTarget; targetId: string; onClose: () => void }) {
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [details, setDetails] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const send = async () => {
    if (reason === null) return;
    setBusy(true);
    setError(null);
    try {
      await community.report(target, targetId, reason, details);
      setDone(true);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card accent style={styles.gap}>
      <Text accessibilityRole="header" style={[typography.heading, styles.text]}>Пожаловаться: {TARGET_LABEL[target].toLowerCase()}</Text>
      {done ? (
        <>
          <Banner tone="info" title="Жалоба отправлена" message="Модератор рассмотрит её, мы сообщим о результате в уведомлениях." />
          <Button label="Закрыть" variant="secondary" onPress={onClose} />
        </>
      ) : (
        <>
          <View style={styles.wrap}>
            {REPORT_REASONS.map((r) => <Chip key={r} label={REPORT_REASON_LABEL[r]} selected={reason === r} onPress={() => setReason(r)} />)}
          </View>
          <TextField label="Пояснение (необязательно)" value={details} onChangeText={setDetails} maxLength={300} multiline />
          {error !== null ? <Banner tone="error" title={error} /> : null}
          <View style={styles.row}>
            <View style={styles.flex}><Button label="Отмена" variant="secondary" onPress={onClose} /></View>
            <View style={styles.flex}><Button label="Отправить" disabled={reason === null} loading={busy} onPress={() => void send()} /></View>
          </View>
        </>
      )}
    </Card>
  );
}

/** Text box with a live counter; used for posts and comments. */
function Composer({ placeholder, max, label, submitLabel, me, onSubmit }: { placeholder: string; max: number; label: string; submitLabel: string; me: CommunityMe | null; onSubmit: (text: string) => Promise<void> }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = textState(text, max);
  const now = Date.now();
  const blocked = me?.mutedUntil != null && me.mutedUntil > now ? `Публикации ограничены модератором ещё на ${untilLabel(me.mutedUntil, now)}.` : me?.postingOpensAt != null && me.postingOpensAt > now ? `Новый аккаунт: публиковать можно через ${untilLabel(me.postingOpensAt, now)}.` : null;
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSubmit(text);
      setText('');
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card style={styles.gap}>
      {blocked !== null ? <Banner tone="warning" title={blocked} /> : null}
      <TextField label={label} value={text} onChangeText={setText} placeholder={placeholder} multiline maxLength={max + 200} hint={`${state.length} / ${max}`} error={state.tooLong ? `Слишком длинно: ${-state.left} лишних символов` : null} />
      {error !== null ? <Banner tone="error" title={error} /> : null}
      <Button label={submitLabel} disabled={!state.canSend || blocked !== null} loading={busy} onPress={() => void submit()} />
    </Card>
  );
}

function PostCard({ post, onOpen, onOpenMember }: { post: PostView; onOpen: () => void; onOpenMember: (id: string) => void }) {
  return (
    <Card style={styles.gap}>
      <Author member={post.author} at={post.createdAt} edited={post.editedAt !== null} onOpen={() => onOpenMember(post.author.id)} />
      <Pressable accessibilityRole="button" accessibilityLabel="Открыть публикацию" onPress={onOpen}>
        <Text style={[typography.body, styles.text]}>{post.text}</Text>
      </Pressable>
      <ReactionBar initialSummary={post.reactions} send={(kind, active) => community.reactToPost(post.id, kind, active)} />
      <Pressable accessibilityRole="button" onPress={onOpen}>
        <Text style={[typography.caption, styles.link]}>{post.commentCount === 0 ? 'Ответить' : `Комментарии: ${post.commentCount}`}</Text>
      </Pressable>
    </Card>
  );
}

function Feed({ me, reloadMe, openDetail, onGoProfile }: { me: CommunityMe | null; reloadMe: () => void; openDetail: (d: Detail) => void; onGoProfile: () => void }) {
  const [items, setItems] = useState<PostView[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [more, setMore] = useState(false);
  const load = useCallback(async () => {
    setError(null);
    try {
      const page = await community.posts();
      setItems(page.items);
      setCursor(page.nextCursor);
    } catch (e) {
      setError(e);
    }
  }, []);
  useEffect(() => void load(), [load]);
  const loadMore = async () => {
    if (cursor === null || more) return;
    setMore(true);
    try {
      const page = await community.posts({ before: cursor });
      setItems((cur) => mergePage(cur ?? [], page.items));
      setCursor(page.nextCursor);
    } catch (e) {
      setError(e);
    } finally {
      setMore(false);
    }
  };
  const hasProfile = me?.profile != null;
  return (
    <View style={styles.gap}>
      {me !== null && !hasProfile ? (
        <Banner tone="info" title="Выберите имя в сообществе" message="Оно видно всем участникам. Почта и данные аккаунта не показываются." action={{ label: 'Выбрать имя', onPress: onGoProfile }} />
      ) : null}
      {hasProfile ? (
        <Composer label="Новая публикация" placeholder="Что думаете о рынке? Без ссылок, сигналов и обещаний прибыли." max={2000} submitLabel="Опубликовать" me={me} onSubmit={async (text) => {
          const created = await community.createPost(text);
          setItems((cur) => [created, ...(cur ?? [])]);
          reloadMe();
        }} />
      ) : null}
      {error !== null && items === null ? (
        <ErrorState title={isOffline(error) ? 'Нет связи с сервером' : 'Не удалось загрузить ленту'} message={explain(error)} onRetry={() => void load()} />
      ) : items === null ? (
        <LoadingState />
      ) : items.length === 0 ? (
        <EmptyState title="Пока тишина" message="Напишите первую публикацию — спокойно и по делу." />
      ) : (
        <>
          {error !== null ? <Banner tone="warning" title={explain(error)} action={{ label: 'Повторить', onPress: () => void loadMore() }} /> : null}
          {items.map((post) => <PostCard key={post.id} post={post} onOpen={() => openDetail({ kind: 'post', id: post.id })} onOpenMember={(id) => openDetail({ kind: 'member', id })} />)}
          {cursor !== null ? <Button label="Показать ещё" variant="secondary" loading={more} onPress={() => void loadMore()} /> : null}
          <Button label="Обновить" variant="ghost" loading={refreshing} onPress={() => { setRefreshing(true); void load().finally(() => setRefreshing(false)); }} />
        </>
      )}
    </View>
  );
}

function PostDetail({ id, me, onBack, onOpenMember }: { id: string; me: CommunityMe | null; onBack: () => void; onOpenMember: (id: string) => void }) {
  const [post, setPost] = useState<PostView | null>(null);
  const [comments, setComments] = useState<CommentView[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reporting, setReporting] = useState<{ type: ReportTarget; id: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setError(null);
    try {
      const [p, c] = await Promise.all([community.post(id), community.comments(id)]);
      setPost(p);
      setComments(c.items);
      setCursor(c.nextCursor);
    } catch (e) {
      setError(e);
    }
  }, [id]);
  useEffect(() => void load(), [load]);
  const guard = async (action: () => Promise<void>) => {
    setActionError(null);
    try {
      await action();
    } catch (e) {
      setActionError(explain(e));
    }
  };
  if (error !== null) {
    const gone = error instanceof ApiError && error.status === 404;
    return (
      <View style={styles.gap}>
        <Button label="← К ленте" variant="ghost" onPress={onBack} />
        {gone ? <EmptyState title="Публикация недоступна" message="Её удалили или скрыли." /> : <ErrorState message={explain(error)} onRetry={() => void load()} />}
      </View>
    );
  }
  if (post === null) return <LoadingState />;
  return (
    <View style={styles.gap}>
      <Button label="← К ленте" variant="ghost" onPress={onBack} />
      <Card style={styles.gap}>
        <Author member={post.author} at={post.createdAt} edited={post.editedAt !== null} onOpen={() => onOpenMember(post.author.id)} />
        <Text selectable style={[typography.body, styles.text]}>{post.text}</Text>
        <ReactionBar initialSummary={post.reactions} send={(kind, active) => community.reactToPost(post.id, kind, active)} />
        <View style={styles.row}>
          {post.mine ? <Button label="Удалить" variant="danger" compact onPress={() => void guard(async () => { await community.deletePost(post.id); onBack(); })} /> : <Button label="Пожаловаться" variant="ghost" compact onPress={() => setReporting({ type: 'post', id: post.id })} />}
        </View>
      </Card>
      {actionError !== null ? <Banner tone="error" title={actionError} /> : null}
      {reporting !== null ? <ReportDialog target={reporting.type} targetId={reporting.id} onClose={() => setReporting(null)} /> : null}
      <SectionLabel>{`Комментарии: ${comments.length}`}</SectionLabel>
      {comments.length === 0 ? <Text style={[typography.caption, styles.muted]}>Комментариев пока нет.</Text> : null}
      {comments.map((c) => (
        <Card key={c.id} style={styles.gap}>
          <Author member={c.author} at={c.createdAt} edited={c.editedAt !== null} onOpen={() => onOpenMember(c.author.id)} />
          <Text selectable style={[typography.body, styles.text]}>{c.text}</Text>
          <ReactionBar initialSummary={c.reactions} send={(kind, active) => community.reactToComment(c.id, kind, active)} />
          <View style={styles.row}>
            {c.mine ? <Button label="Удалить" variant="ghost" compact onPress={() => void guard(async () => { await community.deleteComment(c.id); setComments((cur) => cur.filter((x) => x.id !== c.id)); })} /> : <Button label="Пожаловаться" variant="ghost" compact onPress={() => setReporting({ type: 'comment', id: c.id })} />}
          </View>
        </Card>
      ))}
      {cursor !== null ? <Button label="Ещё комментарии" variant="secondary" onPress={() => void guard(async () => {
        const page = await community.comments(id, cursor);
        setComments((cur) => mergePage(cur, page.items));
        setCursor(page.nextCursor);
      })} /> : null}
      {me?.profile != null ? (
        <Composer label="Ваш комментарий" placeholder="Ответьте по делу" max={1000} submitLabel="Ответить" me={me} onSubmit={async (text) => {
          const created = await community.createComment(id, text);
          setComments((cur) => mergePage(cur, [created]));
        }} />
      ) : (
        <Banner tone="info" title="Чтобы отвечать, выберите имя во вкладке «Профиль»" />
      )}
    </View>
  );
}

function ProfileForm({ me, onSaved }: { me: CommunityMe; onSaved: () => void }) {
  const [name, setName] = useState(me.profile?.displayName ?? '');
  const [bio, setBio] = useState(me.profile?.bio ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  return (
    <Card style={styles.gap}>
      <Text style={[typography.heading, styles.text]}>{me.profile === null ? 'Ваш профиль в сообществе' : 'Редактировать профиль'}</Text>
      <Text style={[typography.caption, styles.muted]}>Публичное имя уникально и видно всем. Почта и данные аккаунта никому не показываются.</Text>
      <TextField label="Имя (3–24 символа)" value={name} onChangeText={setName} maxLength={24} autoCapitalize="words" />
      <TextField label="О себе (до 200 символов)" value={bio} onChangeText={setBio} maxLength={200} multiline hint={`${[...bio].length} / 200`} />
      {error !== null ? <Banner tone="error" title={error} /> : null}
      {saved ? <Banner tone="info" title="Сохранено" /> : null}
      <Button label="Сохранить" loading={busy} disabled={name.trim().length < 3} onPress={() => {
        setBusy(true);
        setError(null);
        setSaved(false);
        community.saveProfile(name, bio).then(() => { setSaved(true); onSaved(); }, (e: unknown) => setError(explain(e))).finally(() => setBusy(false));
      }} />
    </Card>
  );
}

function MemberView({ id, onBack, onOpenPost }: { id: string; onBack: () => void; onOpenPost: (id: string) => void }) {
  const [profile, setProfile] = useState<ProfileView | null>(null);
  const [posts, setPosts] = useState<PostView[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [reporting, setReporting] = useState(false);
  const load = useCallback(async () => {
    setError(null);
    try {
      const [p, list] = await Promise.all([community.profile(id), community.posts({ author: id })]);
      setProfile(p);
      setPosts(list.items);
    } catch (e) {
      setError(e);
    }
  }, [id]);
  useEffect(() => void load(), [load]);
  if (error !== null) return <View style={styles.gap}><Button label="← Назад" variant="ghost" onPress={onBack} /><ErrorState message={explain(error)} onRetry={() => void load()} /></View>;
  if (profile === null) return <LoadingState />;
  return (
    <View style={styles.gap}>
      <Button label="← Назад" variant="ghost" onPress={onBack} />
      <Card style={styles.gap}>
        <View style={styles.authorRow}>
          <Avatar name={profile.displayName} />
          <View style={styles.flex}>
            <Text style={[typography.heading, styles.text]}>{profile.displayName}</Text>
            <Text style={[typography.caption, styles.muted]}>В сообществе с {new Date(profile.joinedAt).toLocaleDateString('ru-RU')} · публикаций: {profile.postCount}</Text>
          </View>
          {profile.staff ? <Pill label="Команда" tone="accent" /> : null}
        </View>
        {profile.bio !== '' ? <Text style={[typography.body, styles.text]}>{profile.bio}</Text> : null}
        <Button label="Пожаловаться на профиль" variant="ghost" compact onPress={() => setReporting(true)} />
      </Card>
      {reporting ? <ReportDialog target="profile" targetId={profile.id} onClose={() => setReporting(false)} /> : null}
      {posts.length === 0 ? <Text style={[typography.caption, styles.muted]}>Публикаций пока нет.</Text> : null}
      {posts.map((p) => <PostCard key={p.id} post={p} onOpen={() => onOpenPost(p.id)} onOpenMember={() => undefined} />)}
    </View>
  );
}

function ModerationCard({ item, onChanged }: { item: ReportItem; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [muteHours, setMuteHours] = useState<string | null>(null);
  const t = item.target;
  const run = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key);
    setError(null);
    try {
      await action();
      onChanged();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(null);
    }
  };
  const reason = `Жалоба: ${REPORT_REASON_LABEL[item.reason]}`.slice(0, 190);
  const contentType = item.targetType === 'post' || item.targetType === 'comment' ? item.targetType : null;
  return (
    <Card style={styles.gap}>
      <View style={styles.wrap}>
        <Pill label={TARGET_LABEL[item.targetType]} tone="info" />
        <Pill label={REPORT_REASON_LABEL[item.reason]} tone="warning" />
        <Pill label={`Жалоб: ${item.reportsOnTarget}`} tone={item.reportsOnTarget > 1 ? 'negative' : 'neutral'} />
        {t.state !== 'visible' ? <Pill label={t.state === 'hidden' ? 'Скрыто' : t.state === 'deleted' ? 'Удалено автором' : 'Нет данных'} tone="neutral" /> : null}
        {t.mutedUntil !== null ? <Pill label={`Мут ещё ${untilLabel(t.mutedUntil, Date.now())}`} tone="negative" /> : null}
      </View>
      {t.author !== null ? <Text style={[typography.caption, styles.muted]}>Автор: {t.author.displayName} · {timeAgo(item.createdAt, Date.now())}</Text> : null}
      {t.text !== null && t.text !== '' ? <Text selectable style={[typography.body, styles.text]}>{t.text}</Text> : null}
      {item.details !== '' ? <Text style={[typography.caption, styles.muted]}>Пояснение: {item.details}</Text> : null}
      {error !== null ? <Banner tone="error" title={error} /> : null}
      <View style={styles.wrap}>
        {contentType !== null && t.state === 'visible' ? <Button label="Скрыть" variant="danger" compact loading={busy === 'hide'} onPress={() => void run('hide', () => community.hide(contentType, item.targetId, reason))} /> : null}
        {contentType !== null && t.state === 'hidden' ? <Button label="Вернуть" variant="secondary" compact loading={busy === 'restore'} onPress={() => void run('restore', () => community.restore(contentType, item.targetId))} /> : null}
        {t.author !== null && t.mutedUntil === null ? <Button label="Мут автора" variant="secondary" compact onPress={() => setMuteHours(muteHours === null ? '24' : null)} /> : null}
        {t.author !== null && t.mutedUntil !== null ? <Button label="Снять мут" variant="secondary" compact loading={busy === 'unmute'} onPress={() => void run('unmute', () => community.unmute(item.targetType === 'profile' ? item.targetId : t.author?.id ?? ''))} /> : null}
        {t.author !== null ? <Button label="Снять реакции автора" variant="secondary" compact loading={busy === 'reactions'} onPress={() => void run('reactions', () => community.removeReactions(t.author?.id ?? '', reason))} /> : null}
      </View>
      {muteHours !== null && t.author !== null ? (
        <View style={styles.gap}>
          <View style={styles.wrap}>{MUTE_CHOICES.map((c) => <Chip key={c.hours} label={c.label} selected={muteHours === c.hours} onPress={() => setMuteHours(c.hours)} />)}</View>
          <Button label="Назначить мут" variant="danger" compact loading={busy === 'mute'} onPress={() => void run('mute', async () => { await community.mute(t.author?.id ?? '', muteHours, reason); setMuteHours(null); })} />
        </View>
      ) : null}
      <View style={styles.row}>
        <View style={styles.flex}><Button label="Меры приняты" compact loading={busy === 'actioned'} onPress={() => void run('actioned', () => community.resolve(item.id, 'actioned'))} /></View>
        <View style={styles.flex}><Button label="Нарушения нет" variant="secondary" compact loading={busy === 'dismissed'} onPress={() => void run('dismissed', () => community.resolve(item.id, 'dismissed'))} /></View>
      </View>
    </Card>
  );
}

function Moderation() {
  const [status, setStatus] = useState<'open' | 'resolved'>('open');
  const [items, setItems] = useState<ReportItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const latest = useRef(status);
  latest.current = status;
  const load = useCallback(async (which: 'open' | 'resolved') => {
    setError(null);
    setItems(null);
    try {
      const page = await community.queue(which);
      if (latest.current === which) {
        setItems(page.items);
        setCursor(page.nextCursor);
      }
    } catch (e) {
      setError(e);
    }
  }, []);
  useEffect(() => void load(status), [load, status]);
  return (
    <View style={styles.gap}>
      <Tabs accessibilityLabel="Очередь жалоб" value={status} onChange={setStatus} options={[{ value: 'open', label: 'Открытые' }, { value: 'resolved', label: 'Рассмотренные' }]} />
      {error !== null ? <ErrorState title="Очередь недоступна" message={explain(error)} onRetry={() => void load(status)} /> : items === null ? <LoadingState /> : items.length === 0 ? <EmptyState title="Очередь пуста" message="Жалоб нет." /> : (
        <>
          {items.map((item) => <ModerationCard key={item.id} item={item} onChanged={() => void load(status)} />)}
          {cursor !== null ? <Button label="Показать ещё" variant="secondary" onPress={() => void community.queue(status, cursor).then((page) => { setItems((cur) => mergePage(cur ?? [], page.items)); setCursor(page.nextCursor); }, (e: unknown) => setError(e))} /> : null}
        </>
      )}
    </View>
  );
}

export function CommunityScreen() {
  const { state } = useAuth();
  const { desktop } = useLayout();
  const [section, setSection] = useState<Section>('feed');
  const [detail, setDetail] = useState<Detail>(null);
  const [me, setMe] = useState<CommunityMe | null>(null);
  const [meError, setMeError] = useState<unknown>(null);
  const reloadMe = useCallback(() => {
    setMeError(null);
    community.me().then(setMe, (e: unknown) => setMeError(e));
  }, []);
  useEffect(() => reloadMe(), [reloadMe]);
  const staff = state.status === 'signedIn' && isModerator(state.roles);
  const disabled = meError instanceof ApiError && meError.code === 'FEATURE_DISABLED';
  if (disabled) return <View style={[styles.content, readable]}><EmptyState title="Сообщество отключено" message="Администратор временно закрыл этот раздел." /></View>;
  if (meError !== null && me === null) return <View style={[styles.content, readable]}><ErrorState title={isOffline(meError) ? 'Нет связи с сервером' : 'Сообщество недоступно'} message={explain(meError)} onRetry={reloadMe} /></View>;

  const sections = [
    { value: 'feed' as const, label: 'Лента' },
    { value: 'profile' as const, label: 'Профиль' },
    { value: 'rules' as const, label: 'Правила' },
    ...(staff ? [{ value: 'moderation' as const, label: 'Модерация' }] : []),
  ];
  const go = (next: Section) => {
    setDetail(null);
    setSection(next);
  };
  const main =
    detail?.kind === 'post' ? <PostDetail id={detail.id} me={me} onBack={() => setDetail(null)} onOpenMember={(id) => setDetail({ kind: 'member', id })} />
    : detail?.kind === 'member' ? <MemberView id={detail.id} onBack={() => setDetail(null)} onOpenPost={(id) => setDetail({ kind: 'post', id })} />
    : section === 'feed' ? <Feed me={me} reloadMe={reloadMe} openDetail={setDetail} onGoProfile={() => go('profile')} />
    : section === 'profile' ? (me === null ? <LoadingState /> : <View style={styles.gap}><ProfileForm me={me} onSaved={reloadMe} />{me.profile !== null ? <MemberView id={me.profile.id} onBack={() => go('feed')} onOpenPost={(id) => setDetail({ kind: 'post', id })} /> : null}</View>)
    : section === 'rules' ? <Rules />
    : <Moderation />;

  return (
    <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={[styles.content, readable, desktop && styles.wide]} keyboardShouldPersistTaps="handled">
        <Banner tone="demo" title="Сообщество VeltriX" message="Обсуждение рынка и приложения. Все сделки в VeltriX — DEMO, публикации не являются инвестиционными советами." />
        <Tabs accessibilityLabel="Разделы сообщества" value={section} onChange={go} options={sections} />
        {desktop ? (
          <View style={styles.columns}>
            <View style={styles.main}>{main}</View>
            <View style={styles.side}>{section !== 'rules' ? <Rules compact /> : null}</View>
          </View>
        ) : (
          main
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: spacing.lg, gap: spacing.md, paddingBottom: spacing.xxxl },
  wide: { maxWidth: 1100 },
  columns: { flexDirection: 'row', gap: spacing.lg, alignItems: 'flex-start' },
  main: { flex: 2, gap: spacing.md },
  side: { flex: 1, gap: spacing.md },
  gap: { gap: spacing.md },
  row: { flexDirection: 'row', gap: spacing.sm, alignItems: 'center' },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  authorRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  avatar: { width: 36, height: 36, borderRadius: radius.pill, backgroundColor: colors.accentMuted, borderWidth: 1, borderColor: colors.accentBorder, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: colors.accent, fontWeight: '800', fontSize: 15 },
  text: { color: colors.textPrimary },
  muted: { color: colors.textSecondary },
  link: { color: colors.accent },
  errorText: { color: colors.negative },
  reaction: { minHeight: 44, paddingHorizontal: spacing.md, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center' },
  reactionOn: { backgroundColor: colors.accentMuted, borderColor: colors.accentBorder },
  reactionTextOn: { color: colors.accent, fontWeight: '700' },
});
