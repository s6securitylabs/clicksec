import { useEffect, useState } from 'react';
import { useRouter } from 'next/router';
import type { SavedSearch } from '@hyperdx/common-utils/dist/types';
import { Anchor, Container, Stack, Text, Title } from '@mantine/core';

import api, { hdxServer } from '@/api';
import { PreviewForm } from '@/components/SplPreviewButton';
import { IS_LOCAL_MODE } from '@/config';
import SearchPage from '@/DBSearchPage';
import { withAppNav } from '@/layout';

export default function SavedSearchPage() {
  return IS_LOCAL_MODE ? <SearchPage /> : <ServerSavedSearch />;
}
function ServerSavedSearch() {
  const { query } = useRouter();
  const me = api.useMe();
  if (!me.data || me.isError)
    return <Text role="alert">Sign in to load this saved query.</Text>;
  const id = query.savedSearchId;
  if (typeof id !== 'string') return <Text>Loading saved query…</Text>;
  return (
    <LoadSavedSearch
      key={JSON.stringify([me.data.id, me.data.team.id, id])}
      id={id}
    />
  );
}
function LoadSavedSearch({ id }: { id: string }) {
  const [saved, setSaved] = useState<SavedSearch>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    hdxServer(`saved-search/${encodeURIComponent(id)}`, {
      retry: 0,
      timeout: 10000,
      signal: request.signal,
    })
      .json<SavedSearch>()
      .then(value => {
        if (!request.signal.aborted) setSaved(value);
      })
      .catch(() => {
        if (!request.signal.aborted) setError(true);
      });
    return () => request.abort();
  }, [id]);
  if (error)
    return (
      <Text role="alert">
        Saved query unavailable. Check your session and team access, then
        reload.
      </Text>
    );
  if (!saved) return <Text>Loading saved query…</Text>;
  if (!saved.spl) return <SearchPage />;
  return (
    <Container size="lg" py="md">
      <Stack>
        <Title order={2}>{saved.name}</Title>
        <Text>
          Saved original SPL. Preview its SQL again before rerunning. Changed
          dependencies require a new inspection in Search; saved SQL is never
          replayed.
        </Text>
        <Text size="sm">
          Source {saved.spl.sourceId}; dataset {saved.spl.dataset}; saved
          mapping revision {saved.spl.mappingRevision}; compiler{' '}
          {saved.spl.compilerVersion}.
        </Text>
        <Anchor href="/search">Start a new query in Search</Anchor>
        <PreviewForm
          sourceId={saved.source}
          from={saved.spl.time.from}
          to={saved.spl.time.to}
          initialQuery={saved.spl.originalQuery}
          savedSearchId={id}
        />
      </Stack>
    </Container>
  );
}
SavedSearchPage.getLayout = withAppNav;
