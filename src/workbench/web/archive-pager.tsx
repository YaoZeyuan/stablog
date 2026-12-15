import React from 'react'
import ReactDOM from 'react-dom'
import { Pagination, Select } from '@arco-design/web-react'
import '@arco-design/web-react/es/Pagination/style/css.js'

const sizes = [10, 20, 50, 100]
type Paging = {
  total: number
  current: number
  pageSize: number
  disabled: boolean
  onChange(page: number, pageSize: number): void
}

function ArchivePager(props: Paging) {
  const [simple, setSimple] = React.useState(() => window.matchMedia('(max-width: 780px)').matches)
  React.useEffect(() => {
    const screen = window.matchMedia('(max-width: 780px)')
    const resize = () => setSimple(screen.matches)
    screen.addEventListener('change', resize)
    return () => screen.removeEventListener('change', resize)
  }, [])

  // 增大页长后可能只剩一页。此时隐藏整条分页栏，仍可在账号旁调小页长。
  if (props.total > sizes[0] && props.total <= props.pageSize) {
    return ReactDOM.createPortal(
      <Select aria-label="每页条数" value={props.pageSize} disabled={props.disabled}
        options={sizes.map(value => ({ value, label: `${value} 条/页` }))}
        onChange={size => props.onChange(1, size)} />,
      document.getElementById('archive-size')!,
    )
  }
  return <Pagination {...props} hideOnSinglePage size="default" sizeCanChange sizeOptions={sizes}
    showJumper simple={simple} bufferSize={1} showTotal={!simple && ((total, [start, end]) =>
      `第 ${start}–${Math.min(end, total)} 条，共 ${total} 条`)} />
}

export function renderPager(container: HTMLElement, props: Paging) {
  ReactDOM.render(<ArchivePager {...props} />, container)
}
