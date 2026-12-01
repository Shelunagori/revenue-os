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
            Demo login: <code>demo@revenue-os.dev</code> / <code>demo-password-123</code>
          </p>
          <p className="mt-2">
            No account?{' '}
            <Link href="/register" className="text-indigo-600 underline">
              Create a merchant
            </Link>
          </p>
        </>
      }
    />
  );
}
