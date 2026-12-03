'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AuthForm } from '../../components/AuthForm';
import { useAuth } from '../../lib/auth';

export default function LoginPage() {
  const { login } = useAuth();
  const router = useRouter();
  return (
    <AuthForm
      title="Log in"
      submitLabel="Log in"
      fields={[
        {
          name: 'email',
          label: 'Email',
          type: 'email',
          autoComplete: 'email',
          defaultValue: 'demo@revenue-os.dev',
        },
        { name: 'password', label: 'Password', type: 'password', autoComplete: 'current-password' },
      ]}
      onSubmit={async (v) => {
        await login({ email: v.email ?? '', password: v.password ?? '' });
        router.push('/dashboard');
      }}
      footer={
        <>
          <p>
            Just looking?{' '}
            <Link href="/" className="font-medium text-accent-text underline">
              Try the demo
            </Link>{' '}
            without an account.
          </p>
          <p className="mt-2">
            No account?{' '}
            <Link href="/register" className="font-medium text-accent-text underline">
              Create a merchant
            </Link>
          </p>
        </>
      }
    />
  );
}
