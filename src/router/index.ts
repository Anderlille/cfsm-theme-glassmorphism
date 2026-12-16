import { createRouter, createWebHashHistory } from 'vue-router'
import { notifyRouteChange } from '@/utils/init'

// CF-Server-Monitor theme routing contract:
//   home   -> /#/
//   detail -> /#/server/:id
//   admin  -> /admin#/admin (served by the built-in CFSM theme, not implemented here)
const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/',
      name: 'home',
      component: () => import('@/views/HomeView.vue'),
    },
    {
      path: '/server/:id',
      name: 'instance-detail',
      component: () => import('@/views/InstanceDetail.vue'),
    },
    {
      // Old Komari-style links keep working.
      path: '/instance/:id',
      redirect: to => ({ name: 'instance-detail', params: { id: to.params.id } }),
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('@/views/ThemeSettings.vue'),
    },
    {
      path: '/:pathMatch(.*)*',
      redirect: '/',
    },
  ],
})

router.afterEach((to) => {
  notifyRouteChange(to.name, to.params)
})

export default router
