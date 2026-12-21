export function validStaffPassword(value: string) {
  const bytes = new TextEncoder().encode(value).length;
  return bytes >= 12 && bytes <= 72;
}

export function recoveryError(temporary: string, personal: string, repeat: string): string {
  if (!validStaffPassword(temporary) || !validStaffPassword(personal))
    return 'Проверьте длину паролей. Используйте не менее 12 символов.';
  if (personal === temporary) return 'Личный пароль должен отличаться от временного.';
  if (personal !== repeat) return 'Пароли не совпадают. Повторите личный пароль.';
  return '';
}
