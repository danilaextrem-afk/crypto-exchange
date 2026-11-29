import type MaterialIcons from '@expo/vector-icons/MaterialIcons';

type Icon = keyof typeof MaterialIcons.glyphMap;
type Route = '/profile' | '/settings' | '/notifications' | '/assistant' | '/support' |
  '/portfolio' | '/history' | '/analytics' | '/journal' | '/futures' | '/converter' |
  '/education' | '/community' | '/favorites' | '/price-alerts' | '/about';

export type Product = {
  title: string;
  description: string;
  keywords?: string;
  icon: Icon;
  route?: Route;
  feature?: 'assistant' | 'community' | 'futures';
};

export const products: readonly Product[] = [
  { title: 'Профиль', description: 'Аккаунт, устройства и безопасность', keywords: '2fa passkeys пароль биометрия', icon: 'person-outline', route: '/profile' },
  { title: 'Настройки', description: 'Настройки приложения и аккаунта', keywords: 'settings язык тема', icon: 'tune', route: '/settings' },
  { title: 'Уведомления', description: 'События аккаунта и рынка', icon: 'notifications-none', route: '/notifications' },
  { title: 'AI Assistant', description: 'Вопросы о торговле и рисках', keywords: 'ии искусственный интеллект', icon: 'auto-awesome', route: '/assistant', feature: 'assistant' },
  { title: 'Поддержка', description: 'Справочный центр и обращения', icon: 'support-agent', route: '/support' },
  { title: 'Портфель DEMO', description: 'Виртуальный баланс и позиции', icon: 'donut-large', route: '/portfolio' },
  { title: 'История DEMO', description: 'Заявки и исполнения в симуляторе', icon: 'receipt-long', route: '/history' },
  { title: 'Аналитика DEMO', description: 'Статистика виртуальных сделок', icon: 'insights', route: '/analytics' },
  { title: 'Журнал сделок DEMO', description: 'Заметки и разбор виртуальных сделок', icon: 'edit-note', route: '/journal' },
  { title: 'Фьючерсы DEMO', description: 'Тренировочные позиции', icon: 'show-chart', route: '/futures', feature: 'futures' },
  { title: 'Конвертер', description: 'Расчёт по справочным ценам', keywords: 'convert обмен курс', icon: 'swap-horiz', route: '/converter' },
  { title: 'Академия', description: 'Уроки торговли и управления риском', icon: 'school', route: '/education' },
  { title: 'Сообщество', description: 'Обсуждения пользователей', icon: 'forum', route: '/community', feature: 'community' },
  { title: 'Избранное', description: 'Сохранённые активы', icon: 'star-outline', route: '/favorites' },
  { title: 'Ценовые оповещения', description: 'Отслеживание заданных уровней', icon: 'notifications-active', route: '/price-alerts' },
  { title: 'О платформе', description: 'Источники данных и режимы VeltriX', icon: 'info-outline', route: '/about' },
  { title: 'P2P', description: 'Сделки между пользователями', icon: 'people-outline' },
  { title: 'Copy Trading', description: 'Копирование сделок трейдеров', icon: 'content-copy' },
  { title: 'VeltriX Bots', description: 'Торговые роботы и стратегии', keywords: 'grid dca twap', icon: 'smart-toy' },
  { title: 'Earn', description: 'Продукты начисления дохода', keywords: 'staking стейкинг', icon: 'savings' },
  { title: 'Crypto Loans', description: 'Займы и обеспечение', icon: 'account-balance' },
  { title: 'Launchpad и Launchpool', description: 'Участие в запуске проектов', icon: 'rocket-launch' },
  { title: 'Web3 Wallet', description: 'Некастодиальные активы и dApps', icon: 'account-balance-wallet' },
  { title: 'VeltriX Pay и Card', description: 'Платежи и карты', icon: 'credit-card' },
  { title: 'Rewards Hub', description: 'Награды и задания', icon: 'redeem' },
  { title: 'VIP и рефералы', description: 'Привилегии и приглашения', icon: 'stars' },
  { title: 'Турниры и лидерборды', description: 'Торговые соревнования', icon: 'emoji-events' },
  { title: 'Субаккаунты и API', description: 'Управление счетами и доступом', icon: 'integration-instructions' },
  { title: 'Институциональный кабинет', description: 'Инструменты организаций', icon: 'business' },
];

function normalize(text: string): string {
  return text.toLowerCase().replaceAll('ё', 'е').trim();
}

export function matchesCatalog(query: string, ...fields: (string | undefined)[]): boolean {
  const content = normalize(fields.filter(Boolean).join(' '));
  return normalize(query).split(/\s+/u).every((token) => content.includes(token));
}
