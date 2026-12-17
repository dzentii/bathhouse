import { dirtyGuard } from './admin/workspace';
import { inject } from '@angular/core';
import { CanActivateFn, CanDeactivateFn, Router, Routes } from '@angular/router';
import { BookingApi } from './core/api/booking-api';
import { AdminAuth, adminGuard, sectionGuard } from './core/admin-auth.service';
import { customerGuard } from './core/customer-auth.service';

const checkChanges: CanDeactivateFn<Parameters<typeof dirtyGuard>[0]> = (component) =>
  !component || !inject(AdminAuth).isLoggedIn() || dirtyGuard(component);
const cabinetEnabled: CanActivateFn = () => inject(BookingApi).supportsCabinet || inject(Router).createUrlTree(['/']);

export const routes: Routes = [
  {
    path: '',
    loadComponent: () => import('./pages/home/home').then((m) => m.HomePage),
    title: 'Сандуновские бани — онлайн-запись',
  },
  {
    path: 'banya/:banyaId',
    loadComponent: () => import('./pages/banya/banya').then((m) => m.BanyaPage),
    title: 'Отделения бани',
  },
  {
    path: 'banya/:banyaId/:departmentId',
    loadComponent: () => import('./pages/department/department').then((m) => m.DepartmentPage),
    title: 'Отделение',
  },
  {
    path: 'banya/:banyaId/:departmentId/seans',
    loadComponent: () => import('./pages/seans/seans').then((m) => m.SeansPage),
    title: 'Выбор сеанса и мест',
  },
  {
    path: 'banya/:banyaId/:departmentId/sauna',
    loadComponent: () => import('./pages/sauna/sauna').then((m) => m.SaunaPage),
    title: 'Выбор времени сауны',
  },
  {
    path: 'order',
    loadComponent: () => import('./pages/order/order').then((m) => m.OrderPage),
    title: 'Оформление заказа',
  },
  {
    path: 'payment/:orderId',
    loadComponent: () => import('./pages/payment/payment').then((m) => m.PaymentPage),
    title: 'Проверка суммы и оплата',
  },
  {
    path: 'my-orders/:orderId',
    loadComponent: () => import('./pages/result/result').then((m) => m.ResultPage),
    data: { recoverOrder: true },
    title: 'Мой заказ',
  },
  {
    path: 'result/:orderId',
    loadComponent: () => import('./pages/result/result').then((m) => m.ResultPage),
    title: 'Результат оплаты',
  },
  {
    path: 'guest-pass',
    loadComponent: () => import('./pages/guest-pass/guest-pass').then((m) => m.GuestPassPage),
    title: 'Гостевой пропуск',
  },
  {
    path: 'ticket/:token',
    loadComponent: () => import('./pages/ticket/ticket').then((m) => m.TicketPage),
    title: 'Электронный билет',
  },

  {
    path: 'cabinet/login',
    canActivate: [cabinetEnabled],
    loadComponent: () => inject(BookingApi).isDemo
      ? import('./cabinet/login/login').then((m) => m.CabinetLoginPage)
      : import('./cabinet/access').then((m) => m.AccessPage),
    title: 'Вход в личный кабинет',
  },
  {
    path: 'cabinet',
    canActivate: [customerGuard],
    loadComponent: () => import('./cabinet/layout/layout').then((m) => m.CabinetLayout),
    children: [
      {
        path: '',
        loadComponent: () => inject(BookingApi).isDemo
          ? import('./cabinet/tickets/tickets').then((m) => m.CabinetTicketsPage)
          : import('./cabinet/history').then((m) => m.HistoryPage),
        title: 'Мои покупки',
      },
      {
        path: 'profile',
        loadComponent: () => inject(BookingApi).isDemo
          ? import('./cabinet/profile/profile').then((m) => m.CabinetProfilePage)
          : import('./cabinet/profile-page').then((m) => m.ProfilePage),
        title: 'Личные данные',
      },
    ],
  },

  {
    path: 'admin/login',
    loadComponent: () => import('./admin/login/login').then((m) => m.AdminLoginPage),
    title: 'Вход администратора',
  },
  {
    path: 'admin',
    canActivate: [adminGuard],
    canActivateChild: [sectionGuard],
    loadComponent: () => import('./admin/layout/layout').then((m) => m.AdminLayout),
    children: [
      { path: '', pathMatch: 'full', children: [] },
      {
        path: 'cashier',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/cashier').then((m) => m.Page),
        title: 'Касса · админка',
      },
      {
        path: 'closures',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/emergency').then((m) => m.Page),
        title: 'Аварийные закрытия · админка',
      },
      {
        path: 'shifts',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/shifts').then((m) => m.Page),
        title: 'Смены · админка',
      },
      {
        path: 'visits',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/visits').then((m) => m.Page),
        title: 'Посещения · админка',
      },
      {
        path: 'operations',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/operations').then((m) => m.Page),
        title: 'Сводка · админка',
      },
      {
        path: 'issues',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/issues').then((m) => m.Page),
        title: 'Проблемы · админка',
      },
      {
        path: 'visitor-recovery',
        loadComponent: () => import('./admin/visitor-recovery').then((m) => m.Page),
        title: 'Восстановление доступа посетителя',
      },
      {
        path: 'employees',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/employees').then((m) => m.Page),
        title: 'Сотрудники · админка',
      },
      {
        path: 'profile',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/profile').then((m) => m.Page),
        title: 'Профиль · админка',
      },
      {
        path: 'departments',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/departments').then((m) => m.Page),
        title: 'Отделения · админка',
      },
      {
        path: 'hall',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/hall').then((m) => m.Page),
        title: 'Схема зала · админка',
      },
      {
        path: 'reports',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/reports').then((m) => m.Page),
        title: 'Отчёты · админка',
      },
      {
        path: 'logs',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/logs').then((m) => m.Page),
        title: 'Журналы · админка',
      },
      {
        path: 'today',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/today/today').then((m) => m.AdminTodayPage),
        title: 'Сегодня · админка',
      },
      {
        path: 'baths',
        loadComponent: () => import('./admin/baths/baths').then((m) => m.AdminBanyasPage),
        title: 'Бани · админка',
      },
      {
        path: 'baths/new',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/baths/bath-form').then((m) => m.AdminBanyaFormPage),
        title: 'Новая баня · админка',
      },
      {
        path: 'baths/:banyaId/readiness',
        loadComponent: () => import('./admin/baths/readiness').then((m) => m.BathReadinessPage),
        title: 'Готовность бани · админка',
      },
      {
        path: 'baths/:banyaId',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/baths/bath-form').then((m) => m.AdminBanyaFormPage),
        title: 'Редактирование бани · админка',
      },
      {
        path: 'orders',
        loadComponent: () => import('./admin/orders/orders').then((m) => m.AdminOrdersPage),
        title: 'Заказы · админка',
      },
      {
        path: 'orders/:orderId',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/order/order').then((m) => m.AdminOrderPage),
        title: 'Заказ · админка',
      },
      {
        path: 'schedule',
        canDeactivate: [checkChanges],
        loadComponent: () =>
          !inject(BookingApi).isDemo
            ? import('./admin/rules').then((m) => m.Page)
            : import('./admin/schedule/schedule').then((m) => m.AdminSchedulePage),
        title: 'Расписание · админка',
      },
      {
        path: 'tariffs',
        canDeactivate: [checkChanges],
        loadComponent: () =>
          !inject(BookingApi).isDemo
            ? import('./admin/rules').then((m) => m.Page)
            : import('./admin/tariffs/tariffs').then((m) => m.AdminTariffsPage),
        title: 'Тарифы · админка',
      },
      {
        path: 'booking-changes',
        canDeactivate: [checkChanges],
        loadComponent: () => import('./admin/booking-changes/page').then((m) => m.Page),
        title: 'Групповые изменения · админка',
      },
      {
        path: 'blocks',
        canDeactivate: [checkChanges],
        loadComponent: () =>
          !inject(BookingApi).isDemo
            ? import('./admin/closures').then((m) => m.Page)
            : import('./admin/blocks/blocks').then((m) => m.AdminBlocksPage),
        title: 'Блокировки · админка',
      },
    ],
  },
  {
    path: '**',
    loadComponent: () => import('./pages/not-found/not-found').then((m) => m.NotFoundPage),
    title: 'Страница не найдена',
  },
];
