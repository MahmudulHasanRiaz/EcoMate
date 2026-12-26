import { useQuery, keepPreviousData } from '@tanstack/react-query'
import { productsApi } from './api'

export function useProductsQuery(query: {
  page?: number; perPage?: number; search?: string; type?: string;
  categoryId?: string; status?: 'active' | 'draft' | 'inactive'; sort?: string; order?: string;
}) {
  const { data, isLoading, isError, error, isFetching } = useQuery({
    queryKey: ['products', query],
    queryFn: () => productsApi.list(query).then((r) => r.data),
    placeholderData: keepPreviousData,
  })
  return { data, isLoading, isError, error, isFetching }
}
