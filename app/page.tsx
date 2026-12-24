import { redirect } from 'next/navigation';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { LandingPage } from './_landing/landing-page';

const title = 'Market Intel | Personal market research';
const description = 'Explore Market Intel, a self-hosted workspace for equity research, paper trading, and trade review.';

export const metadata = {
  title,
  description,
  openGraph: { title, description },
};

export default async function Home() {
  const session = await getServerSession(authOptions);
  if (session?.user) {
    redirect('/dashboard');
  }
  return <LandingPage />;
}
