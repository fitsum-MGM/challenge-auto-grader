import { redirect } from 'next/navigation';
import { getSession } from '@/lib/session';
import { LoginForm } from './login-form';
import styles from './login.module.css';

export const dynamic = 'force-dynamic';

export default async function LoginPage() {
  const session = await getSession();
  if (session) {
    redirect('/submissions');
  }

  return (
    <main className={styles.container}>
      <section className={styles.card} aria-labelledby="login-heading">
        <h1 id="login-heading" className={styles.title}>
          Reviewer Sign In
        </h1>
        <p className={styles.subtitle}>
          Challenge Auto-Grader — Reviewer &amp; Admin Dashboard
        </p>
        <LoginForm />
      </section>
    </main>
  );
}
