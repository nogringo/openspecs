/** To the minute, since an author often publishes several versions in one day. */
export const VersionTime = ({ at }: { at: number }) => {
  const iso = new Date(at * 1000).toISOString();
  return (
    <time dateTime={iso} title="UTC" className="whitespace-nowrap">
      {iso.slice(0, 16).replace("T", " ")}
    </time>
  );
};
