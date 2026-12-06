// src/App.tsx
import { lazy } from 'react';
import { Legend } from '@/widgets/Chart/';
const Chart = lazy(() => import('@/widgets/Chart/'));
export function App() { Legend(); return <Chart />; }
