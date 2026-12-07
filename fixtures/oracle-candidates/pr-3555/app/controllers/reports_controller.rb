class ReportsController
  def index
    render inertia: 'Reports/Index', props: {
      user_display_name: @w,
      never_drawn: @n,
      total: @t
    }
  end
end
