import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { Button, DemoBadge, EmptyState, LoadingState, ScreenHeader } from '../components';
import { colors, radius, spacing, typography } from '../theme';
import { Banner, Card, Divider, ListRow, Pill, Segmented } from '../ui/kit';
import { readable, useLayout } from '../ui/layout';
import { COURSES, FAQ, FAQ_GROUPS, LESSONS, getCourse, getLesson, lessonsOf } from './content';
import { courseProgress, type EducationProgress, type ProgressAction } from './progress';
import { SCENARIOS, defaultValues, getScenario, type Scenario } from './scenarios';
import { searchFaq, searchLessons } from './search';
import type { Course, FaqEntry, Lesson } from './types';
import { useEducationProgress } from './useEducationProgress';

type View_ = { k: 'home' } | { k: 'course'; id: string } | { k: 'lesson'; id: string } | { k: 'scenario'; id: string } | { k: 'faq' };

function ProgressBar({ percent }: { percent: number }) {
  return (
    <View accessibilityRole="progressbar" accessibilityLabel={`Прогресс ${percent}%`} style={styles.track}>
      <View style={[styles.fill, { width: `${percent}%` }]} />
    </View>
  );
}

function CourseCard({ course, progress, onPress }: { course: Course; progress: EducationProgress; onPress: () => void }) {
  const p = courseProgress(progress, lessonsOf(course.id));
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Курс «${course.title}», прогресс ${p.percent}%`} onPress={onPress} style={({ pressed }) => [styles.courseCard, pressed && styles.pressed]}>
      <View style={styles.courseHead}>
        <View style={styles.courseIcon}>
          <MaterialIcons name={course.icon} size={22} color={colors.accent} />
        </View>
        <View style={styles.flex}>
          <Text style={[typography.heading, { color: colors.textPrimary }]}>{course.title}</Text>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>{course.subtitle}</Text>
        </View>
      </View>
      <ProgressBar percent={p.percent} />
      <Text style={[typography.caption, { color: colors.textTertiary }]}>{`Прочитано ${p.read} из ${p.total} · тесты ${p.passed} из ${p.total} · ${p.percent}%`}</Text>
    </Pressable>
  );
}

function LessonList({ lessons, progress, onOpen }: { lessons: readonly Lesson[]; progress: EducationProgress; onOpen: (id: string) => void }) {
  return (
    <Card style={styles.list}>
      {lessons.map((l, i) => (
        <View key={l.id}>
          {i > 0 ? <Divider /> : null}
          <ListRow
            title={l.title}
            subtitle={l.summary}
            onPress={() => onOpen(l.id)}
            right={
              <View style={styles.badges}>
                {progress.quiz[l.id]?.passed === true ? <Pill label="Тест" tone="positive" /> : null}
                {progress.read[l.id] === true ? <Pill label="Прочитано" tone="accent" /> : null}
              </View>
            }
          />
        </View>
      ))}
    </Card>
  );
}

function Quiz({ lesson, progress, dispatch }: { lesson: Lesson; progress: EducationProgress; dispatch: (a: ProgressAction) => void }) {
  const [answers, setAnswers] = useState<Record<string, number>>({});
  const [checked, setChecked] = useState(false);
  const record = progress.quiz[lesson.id];
  const complete = lesson.quiz.every((x) => answers[x.id] !== undefined);
  const correct = lesson.quiz.filter((x) => x.options[answers[x.id] ?? -1]?.correct === true).length;

  const check = () => {
    setChecked(true);
    dispatch({ type: 'markRead', lessonId: lesson.id });
    dispatch({ type: 'quizResult', lessonId: lesson.id, correct, total: lesson.quiz.length });
  };

  return (
    <View style={styles.gap}>
      <Text style={[typography.heading, { color: colors.textPrimary }]}>Проверьте себя</Text>
      {record !== undefined && !checked ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{`Лучший результат: ${record.correct} из ${record.total}${record.passed ? ' · тест пройден' : ''}`}</Text> : null}
      {lesson.quiz.map((x, qi) => (
        <Card key={x.id} style={styles.quizCard}>
          <Text style={[typography.bodyStrong, { color: colors.textPrimary }]}>{`${qi + 1}. ${x.text}`}</Text>
          {x.options.map((o, oi) => {
            const selected = answers[x.id] === oi;
            const showRight = checked && o.correct;
            const showWrong = checked && selected && !o.correct;
            return (
              <Pressable
                key={o.text}
                accessibilityRole="radio"
                accessibilityState={{ selected }}
                aria-checked={selected}
                disabled={checked}
                onPress={() => setAnswers((a) => ({ ...a, [x.id]: oi }))}
                style={[styles.option, selected && styles.optionSelected, showRight && styles.optionRight, showWrong && styles.optionWrong]}
              >
                <Text style={[typography.body, { color: colors.textPrimary }]}>{o.text}</Text>
              </Pressable>
            );
          })}
          {checked ? <Text style={[typography.caption, { color: colors.textSecondary }]}>{x.explanation}</Text> : null}
        </Card>
      ))}
      {checked ? (
        <View style={styles.gap}>
          <Banner tone={correct === lesson.quiz.length ? 'info' : 'warning'} title={`Верно: ${correct} из ${lesson.quiz.length}`} message="Объяснения показаны под вопросами. Тест можно пройти заново." />
          <Button variant="secondary" label="Пройти заново" onPress={() => { setAnswers({}); setChecked(false); }} />
        </View>
      ) : (
        <Button label="Проверить ответы" disabled={!complete} onPress={check} />
      )}
    </View>
  );
}

function LessonView({ lesson, progress, dispatch, open }: { lesson: Lesson; progress: EducationProgress; dispatch: (a: ProgressAction) => void; open: (v: View_) => void }) {
  const siblings = lessonsOf(lesson.courseId);
  const idx = siblings.findIndex((l) => l.id === lesson.id);
  const prev = siblings[idx - 1];
  const next = siblings[idx + 1];
  const course = getCourse(lesson.courseId);
  const read = progress.read[lesson.id] === true;
  return (
    <View style={styles.gap}>
      <View style={styles.rowWrap}>
        {course ? <Pill label={course.title} tone="neutral" /> : null}
        {lesson.demo === true ? <DemoBadge /> : null}
      </View>
      <Text accessibilityRole="header" style={[typography.title, { color: colors.textPrimary }]}>{lesson.title}</Text>
      {lesson.body.map((p, i) => (
        <Text key={i} style={[typography.body, { color: colors.textSecondary }]}>{p}</Text>
      ))}
      <Text style={[typography.caption, { color: colors.textTertiary }]}>Материал образовательный и не является инвестиционной рекомендацией.</Text>
      {lesson.scenarioId !== undefined ? <Button variant="secondary" label="Открыть интерактивный сценарий" onPress={() => open({ k: 'scenario', id: lesson.scenarioId! })} /> : null}
      <Button variant={read ? 'ghost' : 'secondary'} label={read ? 'Отмечено как прочитанное' : 'Отметить прочитанным'} disabled={read} onPress={() => dispatch({ type: 'markRead', lessonId: lesson.id })} />
      <Quiz key={lesson.id} lesson={lesson} progress={progress} dispatch={dispatch} />
      {idx === siblings.length - 1 && course ? <Banner tone="warning" title="Риск-напоминание" message={course.riskReminder} /> : null}
      <View style={styles.rowWrap}>
        {prev ? <Button compact variant="ghost" label="← Предыдущий" onPress={() => open({ k: 'lesson', id: prev.id })} /> : null}
        {next ? <Button compact variant="ghost" label="Следующий →" onPress={() => open({ k: 'lesson', id: next.id })} /> : null}
      </View>
    </View>
  );
}

function ScenarioView({ scenario }: { scenario: Scenario }) {
  const [values, setValues] = useState<Record<string, string>>(() => defaultValues(scenario));
  const [step, setStep] = useState(0);
  const steps = useMemo(() => scenario.run(values), [scenario, values]);
  const current = steps[Math.min(step, steps.length - 1)]!;
  const tone = current.tone === 'positive' ? colors.positive : current.tone === 'negative' ? colors.negative : current.tone === 'warning' ? colors.warning : colors.textPrimary;
  const setParam = (key: string, value: string) => {
    setValues((v) => ({ ...v, [key]: value }));
    setStep(0);
  };
  return (
    <View style={styles.gap}>
      <DemoBadge label="DEMO · учебный пример" />
      <Text accessibilityRole="header" style={[typography.title, { color: colors.textPrimary }]}>{scenario.title}</Text>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>Симуляция на клиенте с выдуманными числами. Это не рыночные данные и не прогноз.</Text>
      {scenario.params.map((p) => (
        <View key={p.key} style={styles.gap}>
          <Text style={[typography.label, { color: colors.textTertiary }]}>{p.label}</Text>
          <Segmented options={p.options} value={values[p.key] ?? p.options[0]!.value} onChange={(v) => setParam(p.key, v)} accessibilityLabel={p.label} />
        </View>
      ))}
      <Card accent style={styles.stepCard}>
        <Text style={[typography.label, { color: colors.textTertiary }]}>{`Шаг ${Math.min(step, steps.length - 1) + 1} из ${steps.length}`}</Text>
        <Text style={[typography.heading, { color: tone }]}>{current.title}</Text>
        <Text style={[typography.body, { color: colors.textSecondary }]}>{current.text}</Text>
        {current.rows?.map((r) => (
          <View key={r.label} style={styles.kv}>
            <Text style={[typography.mono, { color: colors.textTertiary }]}>{r.label}</Text>
            <Text style={[typography.mono, { color: colors.textPrimary }]}>{r.value}</Text>
          </View>
        ))}
      </Card>
      <ProgressBar percent={Math.round(((Math.min(step, steps.length - 1) + 1) / steps.length) * 100)} />
      <View style={styles.rowWrap}>
        <Button compact variant="secondary" label="Назад" disabled={step === 0} onPress={() => setStep((s) => Math.max(0, s - 1))} />
        <Button compact label="Далее" disabled={step >= steps.length - 1} onPress={() => setStep((s) => Math.min(steps.length - 1, s + 1))} />
        <Button compact variant="ghost" label="Сначала" onPress={() => setStep(0)} />
      </View>
    </View>
  );
}

function FaqItem({ entry, expanded, onToggle }: { entry: FaqEntry; expanded: boolean; onToggle: () => void }) {
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        aria-expanded={expanded}
        accessibilityLabel={entry.question}
        onPress={onToggle}
        style={({ pressed }) => [styles.faqHead, pressed && styles.pressed]}
      >
        <Text style={[typography.bodyStrong, styles.flex, { color: colors.textPrimary }]}>{entry.question}</Text>
        <MaterialIcons name={expanded ? 'expand-less' : 'expand-more'} size={22} color={colors.textSecondary} />
      </Pressable>
      {expanded ? <Text style={[typography.body, styles.faqAnswer, { color: colors.textSecondary }]}>{entry.answer}</Text> : null}
    </View>
  );
}

function FaqList({ entries, grouped }: { entries: readonly FaqEntry[]; grouped: boolean }) {
  const [openIds, setOpenIds] = useState<Record<string, boolean>>({});
  const toggle = (id: string) => setOpenIds((o) => ({ ...o, [id]: o[id] !== true }));
  const renderCard = (list: readonly FaqEntry[]) => (
    <Card style={styles.list}>
      {list.map((e, i) => (
        <View key={e.id}>
          {i > 0 ? <Divider /> : null}
          <FaqItem entry={e} expanded={openIds[e.id] === true} onToggle={() => toggle(e.id)} />
        </View>
      ))}
    </Card>
  );
  if (!grouped) return renderCard(entries);
  return (
    <View style={styles.gap}>
      {FAQ_GROUPS.map((g) => {
        const list = entries.filter((e) => e.group === g.id);
        return list.length === 0 ? null : (
          <View key={g.id} style={styles.gap}>
            <Text style={[typography.label, { color: colors.textTertiary }]}>{g.title}</Text>
            {renderCard(list)}
          </View>
        );
      })}
    </View>
  );
}

function FaqView() {
  return (
    <View style={styles.gap}>
      <Text accessibilityRole="header" style={[typography.title, { color: colors.textPrimary }]}>Частые вопросы</Text>
      <Text style={[typography.caption, { color: colors.textSecondary }]}>Краткие ответы о возможностях приложения. Торговля в VeltriX — DEMO на виртуальные средства; ответы носят справочный характер и не являются инвестиционной рекомендацией.</Text>
      <FaqList entries={FAQ} grouped />
    </View>
  );
}

function Home({ progress, open }: { progress: EducationProgress; open: (v: View_) => void }) {
  return (
    <View style={styles.gap}>
      <Banner tone="demo" title="Обучение" message="Короткие уроки, тесты и сценарии. Всё работает без интернета; прогресс хранится только на этом устройстве. Материалы общие и не являются инвестиционной рекомендацией." />
      <Text style={[typography.label, { color: colors.textTertiary }]}>Курсы</Text>
      {COURSES.map((c) => <CourseCard key={c.id} course={c} progress={progress} onPress={() => open({ k: 'course', id: c.id })} />)}
      <ListRow icon="help-outline" title="Частые вопросы" subtitle={`${FAQ.length} ответов: аккаунт, DEMO, фьючерсы, график, сообщество, AI`} onPress={() => open({ k: 'faq' })} />
      <Text style={[typography.label, { color: colors.textTertiary }]}>Интерактивные сценарии</Text>
      <Card style={styles.list}>
        {SCENARIOS.map((s, i) => (
          <View key={s.id}>
            {i > 0 ? <Divider /> : null}
            <ListRow icon="play-circle-outline" title={s.title} subtitle={s.summary} onPress={() => open({ k: 'scenario', id: s.id })} />
          </View>
        ))}
      </Card>
    </View>
  );
}

function SearchBox({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <View style={styles.search}>
      <MaterialIcons name="search" size={20} color={colors.textTertiary} />
      <TextInput
        accessibilityLabel="Поиск по урокам и вопросам"
        value={value}
        onChangeText={onChange}
        placeholder="Поиск по урокам и вопросам"
        placeholderTextColor={colors.textTertiary}
        selectionColor={colors.accent}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
        style={[typography.body, styles.searchInput]}
      />
      {value.length > 0 ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Очистить поиск" hitSlop={8} onPress={() => onChange('')}>
          <MaterialIcons name="close" size={20} color={colors.textSecondary} />
        </Pressable>
      ) : null}
    </View>
  );
}

/** Education: courses, lessons with quizzes, interactive scenarios. Content is local (offline). */
export function EducationScreen({ onBack }: { onBack: () => void }) {
  const { desktop } = useLayout();
  const { progress, ready, dispatch } = useEducationProgress();
  const [view, setView] = useState<View_>({ k: 'home' });
  const [query, setQuery] = useState('');
  const results = useMemo(() => searchLessons(query, LESSONS), [query]);
  const faqResults = useMemo(() => searchFaq(query, FAQ, FAQ_GROUPS), [query]);
  const searching = query.trim() !== '';

  const open = (v: View_) => {
    setView(v);
    setQuery('');
  };
  const back = () => {
    if (view.k === 'lesson') {
      const l = getLesson(view.id);
      setView(l ? { k: 'course', id: l.courseId } : { k: 'home' });
    } else if (view.k !== 'home') setView({ k: 'home' });
    else onBack();
  };

  let title = 'Обучение';
  if (view.k === 'course') title = getCourse(view.id)?.title ?? title;
  if (view.k === 'lesson') title = 'Урок';
  if (view.k === 'scenario') title = 'Сценарий';
  if (view.k === 'faq') title = 'Частые вопросы';

  const searchPane = searching ? (
    results.length === 0 && faqResults.length === 0 ? (
      <EmptyState title="Ничего не найдено" message="Попробуйте другое слово: например «стакан», «OCO» или «2FA»." actionLabel="Сбросить поиск" onAction={() => setQuery('')} />
    ) : (
      <View style={styles.gap}>
        {results.length > 0 ? (
          <View style={styles.gap}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>{`Найдено уроков: ${results.length}`}</Text>
            <LessonList lessons={results} progress={progress} onOpen={(id) => open({ k: 'lesson', id })} />
          </View>
        ) : null}
        {faqResults.length > 0 ? (
          <View style={styles.gap}>
            <Text style={[typography.caption, { color: colors.textSecondary }]}>{`Найдено вопросов: ${faqResults.length}`}</Text>
            <FaqList key={query} entries={faqResults} grouped={false} />
          </View>
        ) : null}
      </View>
    )
  ) : null;

  const lesson = view.k === 'lesson' ? getLesson(view.id) : undefined;
  const scenario = view.k === 'scenario' ? getScenario(view.id) : undefined;
  const course = view.k === 'course' ? getCourse(view.id) : undefined;

  let main = <Home progress={progress} open={open} />;
  if (course) {
    main = (
      <View style={styles.gap}>
        <Text accessibilityRole="header" style={[typography.title, { color: colors.textPrimary }]}>{course.title}</Text>
        <Text style={[typography.body, { color: colors.textSecondary }]}>{course.subtitle}</Text>
        <ProgressBar percent={courseProgress(progress, lessonsOf(course.id)).percent} />
        <LessonList lessons={lessonsOf(course.id)} progress={progress} onOpen={(id) => open({ k: 'lesson', id })} />
        <Banner tone="warning" title="Риск-напоминание" message={course.riskReminder} />
      </View>
    );
  } else if (lesson) main = <LessonView lesson={lesson} progress={progress} dispatch={dispatch} open={open} />;
  else if (view.k === 'faq') main = <FaqView />;
  else if (scenario) main = <ScenarioView key={scenario.id} scenario={scenario} />;
  else if (view.k !== 'home') main = <EmptyState title="Материал не найден" actionLabel="К списку курсов" onAction={() => setView({ k: 'home' })} />;

  if (!ready) {
    return (
      <View style={styles.flex}>
        <ScreenHeader title="Обучение" onBack={onBack} />
        <LoadingState message="Загружаем прогресс…" />
      </View>
    );
  }

  if (desktop) {
    return (
      <View style={styles.flex}>
        <ScreenHeader title="Обучение" subtitle="Курсы, тесты и сценарии" onBack={onBack} />
        <View style={styles.wide}>
          <ScrollView style={styles.sidebar} contentContainerStyle={styles.sideContent}>
            <SearchBox value={query} onChange={setQuery} />
            {searching ? searchPane : (
              <View style={styles.gap}>
                {COURSES.map((c) => <CourseCard key={c.id} course={c} progress={progress} onPress={() => open({ k: 'course', id: c.id })} />)}
                <ListRow icon="help-outline" title="Частые вопросы" subtitle={`${FAQ.length} ответов`} onPress={() => open({ k: 'faq' })} />
              </View>
            )}
          </ScrollView>
          <ScrollView style={styles.flex} contentContainerStyle={styles.mainContent}>
            <View style={styles.readableCol}>{main}</View>
          </ScrollView>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.flex}>
      <ScreenHeader title={title} onBack={back} />
      <ScrollView contentContainerStyle={[styles.content, readable]} keyboardShouldPersistTaps="handled">
        {view.k === 'home' ? <SearchBox value={query} onChange={setQuery} /> : null}
        {searching && view.k === 'home' ? searchPane : main}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { padding: spacing.lg, gap: spacing.lg, paddingBottom: spacing.xxxl },
  gap: { gap: spacing.md },
  list: { padding: 0 },
  rowWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, alignItems: 'center' },
  badges: { flexDirection: 'row', gap: spacing.xs, alignItems: 'center' },
  pressed: { opacity: 0.85 },
  courseCard: { backgroundColor: colors.surface, borderRadius: radius.lg, borderWidth: 1, borderColor: colors.border, padding: spacing.lg, gap: spacing.md },
  courseHead: { flexDirection: 'row', gap: spacing.md, alignItems: 'center' },
  courseIcon: { width: 44, height: 44, borderRadius: radius.md, backgroundColor: colors.accentMuted, alignItems: 'center', justifyContent: 'center' },
  track: { height: 6, borderRadius: radius.pill, backgroundColor: colors.surfaceHigh, overflow: 'hidden' },
  fill: { height: 6, borderRadius: radius.pill, backgroundColor: colors.accent },
  quizCard: { gap: spacing.sm },
  option: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: spacing.md, backgroundColor: colors.surfaceElevated },
  optionSelected: { borderColor: colors.accentBorder, backgroundColor: colors.accentMuted },
  optionRight: { borderColor: colors.positive, backgroundColor: colors.positiveMuted },
  optionWrong: { borderColor: colors.negative, backgroundColor: colors.negativeMuted },
  faqHead: { flexDirection: 'row', alignItems: 'center', gap: spacing.md, padding: spacing.lg, minHeight: 48 },
  faqAnswer: { paddingHorizontal: spacing.lg, paddingBottom: spacing.lg },
  stepCard: { gap: spacing.sm },
  kv: { flexDirection: 'row', justifyContent: 'space-between' },
  search: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm, backgroundColor: colors.surface, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, paddingHorizontal: spacing.md, minHeight: 48 },
  searchInput: { flex: 1, color: colors.textPrimary, paddingVertical: spacing.sm },
  wide: { flex: 1, flexDirection: 'row' },
  sidebar: { width: 380, flexGrow: 0, borderRightWidth: 1, borderRightColor: colors.border },
  sideContent: { padding: spacing.lg, gap: spacing.lg },
  mainContent: { padding: spacing.xl, paddingBottom: spacing.xxxl },
  readableCol: { width: '100%', maxWidth: 760, alignSelf: 'center' },
});
