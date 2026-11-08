import AsyncStorage from '@react-native-async-storage/async-storage';

import { createKeyValueFavoritesStorage } from './favoritesStorage';

/** Избранное на устройстве: сохраняется после закрытия приложения. */
export const asyncFavoritesStorage = createKeyValueFavoritesStorage(AsyncStorage);
