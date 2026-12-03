import { Redirect } from 'expo-router';
import { Loading, Screen } from '../components/ui';
import { useSession } from '../lib/session';

export default function Index() {
  const { user, ready } = useSession();
  if (!ready) {
    return (
      <Screen>
        <Loading />
      </Screen>
    );
  }
  return <Redirect href={user ? '/home' : '/login'} />;
}
