import type { ConverterError } from '../types/converter';

export interface ErrorText {
  title: string;
  message: string;
}

/** Понятные пользователю сообщения об ошибках получения курса. */
export function describeError(error: ConverterError): ErrorText {
  switch (error.kind) {
    case 'offline':
      return {
        title: 'Нет подключения к интернету',
        message: 'Проверьте сеть и повторите попытку. Курс не показывается, пока его не удалось загрузить.',
      };
    case 'timeout':
      return {
        title: 'Сервис курсов не отвечает',
        message: 'Запрос занял слишком много времени. Попробуйте ещё раз через несколько секунд.',
      };
    case 'rate_limited':
      return {
        title: 'Слишком много запросов',
        message:
          error.retryAfterSec !== undefined
            ? `Лимит запросов CoinGecko исчерпан. Повторите через ${error.retryAfterSec} с.`
            : 'Лимит запросов CoinGecko исчерпан. Подождите немного и повторите.',
      };
    case 'auth':
      return {
        title: 'Доступ к API курсов отклонён',
        message: 'Проверьте настройки API-ключа CoinGecko в конфигурации модуля конвертера.',
      };
    case 'server':
      return {
        title: 'Сервис курсов временно недоступен',
        message: 'Повторите попытку позже.',
      };
    case 'bad_response':
      return {
        title: 'Не удалось прочитать ответ сервиса',
        message: 'Сервис вернул неожиданные данные. Повторите попытку позже.',
      };
    case 'missing_rate':
      return {
        title: 'Курс недоступен',
        message: error.detail
          ? `CoinGecko не вернул цену для ${error.detail}. Выберите другую валюту или повторите позже.`
          : 'CoinGecko не вернул цену для выбранной пары. Выберите другую валюту или повторите позже.',
      };
    case 'aborted':
    default:
      return { title: 'Запрос отменён', message: 'Повторите попытку.' };
  }
}
