import { Fragment } from 'react'
import { formatFingerprint } from '@/utils/certificateTrust'

/**
 * A fingerprint that wraps between groups of eight bytes, or between any two bytes where a line is
 * narrower than a group. `<wbr>` and not a zero-width space: the copied value must paste into the
 * trust field, which accepts only digits, colons and spaces.
 */
export function CertificateFingerprint({ value }: { value: string }) {
  return formatFingerprint(value).split(' ').map((group, index) => (
    <Fragment key={index}>
      {index > 0 && ' '}
      <span className="inline-block">
        {group.match(/[^:]+:?/g)?.map((byte, position) => <Fragment key={position}>{byte}<wbr /></Fragment>)}
      </span>
    </Fragment>
  ))
}
