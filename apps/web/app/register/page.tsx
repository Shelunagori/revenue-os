'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AuthForm } from '../../components/AuthForm';
import { useAuth } from '../../lib/auth';

export default function RegisterPage() {
  const { register } = useAuth();
  const router = useRouter();
  return (
    <AuthForm
      title="Create a merchant account"
      submitLabel="Create account"
      fields={[
        { name: 'tenantName', label: 'Store name', type: 'text', autoComplete: 'organization' },
        { name: 'email', label: 'Email', type: 'email', autoComplete: 'email' },
        {
          name: 'password',
          label: 'Password (min 10 chars)',
          type: 'password',
          autoComplete: 'new-password',
        },
      ]}
      onSubmit={async (v) => {
        await register({
          tenantName: v.tenantName ?? '',
          email: v.email ?? '',
          password: v.password ?? '',
        });
        router.push('/dashboard');
      }}
      footer={
        <p>
          Already registered?{' '}
          <Link href="/login" className="font-medium text-accent-text underline">
            Log in
          </Link>
        </p>
      }
    />
  );
}
